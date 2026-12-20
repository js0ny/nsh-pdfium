use std::collections::HashMap;
use std::fmt;
use std::iter;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, OnceLock, PoisonError, RwLock};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use pdfium_render::prelude::{
    PdfAction, PdfBitmap, PdfBitmapFormat, PdfBookmark, PdfDestination, PdfDocument,
    PdfDocumentMetadataTagType, PdfPage, PdfPoints, PdfRect, PdfRenderConfig, Pdfium, PdfiumError,
    PdfiumInternalError,
};
use url::Url;

use crate::cache::LruCache;
use crate::text::PageText;
use crate::types::{
    CroppedRegion, DocumentInfo, LinkTarget, PageLayout, PageSize, PdfLink, Rect, RenderedPage,
    SearchResults, TocNode,
};

pub const DEFAULT_MAX_MATCHES: u32 = 200;
pub const LIBRARY_PATH_VAR: &str = "PDFIUM_DYNAMIC_LIB_PATH";

const RENDER_CACHE_BYTES: usize = 96 * 1024 * 1024;
const TEXT_CACHE_PAGES: usize = 512;
const MAX_BITMAP_PIXELS: f32 = 40_000_000.0;
const MAX_OUTLINE_DEPTH: usize = 64;

/// PDFium only converts coordinates to whole device pixels, so sample at 1/100 pt.
const TRANSFORM_RESOLUTION: f32 = 100.0;
const TRANSFORM_BASELINE_PT: f32 = 1000.0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    LibraryUnavailable(String),
    Open { path: String, reason: String },
    UnknownDocument(String),
    PageOutOfRange { page_index: u32, page_count: u32 },
    InvalidArgument(&'static str),
    Pdfium(String),
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LibraryUnavailable(reason) => write!(
                f,
                "PDFium is unavailable (set {LIBRARY_PATH_VAR} to its directory): {reason}"
            ),
            Self::Open { path, reason } => write!(f, "cannot open `{path}`: {reason}"),
            Self::UnknownDocument(doc_id) => write!(f, "no open document `{doc_id}`"),
            Self::PageOutOfRange {
                page_index,
                page_count,
            } => write!(
                f,
                "page index {page_index} is out of range for {page_count} page(s)"
            ),
            Self::InvalidArgument(reason) => f.write_str(reason),
            Self::Pdfium(reason) => write!(f, "PDFium error: {reason}"),
        }
    }
}

impl std::error::Error for EngineError {}

impl From<PdfiumError> for EngineError {
    fn from(err: PdfiumError) -> Self {
        Self::Pdfium(err.to_string())
    }
}

type Result<T> = std::result::Result<T, EngineError>;

struct OpenDocument {
    pdf: PdfDocument<'static>,
    uri: String,
    text: LruCache<u32, Arc<PageText>>,
}

/// Kept outside the engine so that laying out pages never waits for a render to finish.
static PAGE_SIZES: LazyLock<RwLock<HashMap<String, Vec<PageSize>>>> =
    LazyLock::new(RwLock::default);

#[derive(Clone, PartialEq, Eq, Hash)]
struct RenderKey {
    doc_id: String,
    page_index: u32,
    scale_bits: u32,
}

struct Engine {
    pdfium: &'static Pdfium,
    documents: HashMap<String, OpenDocument>,
    renders: LruCache<RenderKey, Arc<RenderedPage>>,
    next_id: u64,
}

fn library_path() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os(LIBRARY_PATH_VAR).filter(|path| !path.is_empty())?);
    Some(if path.is_dir() {
        Pdfium::pdfium_platform_library_name_at_path(&path)
    } else {
        path
    })
}

/// Runs `f` with exclusive access to the engine: PDFium is not re-entrant, and a page must not be
/// closed by another thread halfway through an operation.
fn with_engine<T>(f: impl FnOnce(&mut Engine) -> Result<T>) -> Result<T> {
    static ENGINE: OnceLock<std::result::Result<Mutex<Engine>, String>> = OnceLock::new();

    let engine = ENGINE
        .get_or_init(|| {
            let bindings = match library_path() {
                Some(path) => Pdfium::bind_to_library(path),
                None => Pdfium::bind_to_system_library(),
            }
            .map_err(|err| err.to_string())?;
            Ok(Mutex::new(Engine {
                pdfium: Box::leak(Box::new(Pdfium::new(bindings))),
                documents: HashMap::new(),
                renders: LruCache::new(RENDER_CACHE_BYTES),
                next_id: 1,
            }))
        })
        .as_ref()
        .map_err(|reason| EngineError::LibraryUnavailable(reason.clone()))?;
    f(&mut engine.lock().unwrap_or_else(PoisonError::into_inner))
}

/// Opens a PDF from a file path or `file://` URI and keeps it parsed until [`close`].
pub fn open(path: &str) -> Result<DocumentInfo> {
    let fail = |reason: String| EngineError::Open {
        path: path.to_owned(),
        reason,
    };
    let file = match Url::parse(path) {
        Ok(url) if url.scheme() == "file" => url
            .to_file_path()
            .map_err(|()| fail("not a local file URI".into()))?,
        _ => PathBuf::from(path),
    };
    let file = file.canonicalize().map_err(|err| fail(err.to_string()))?;
    let uri = file_uri(&file).ok_or_else(|| fail("path has no URI form".into()))?;
    // Held in memory: PDFium reads lazily, so a file rewritten on disk would corrupt an open one.
    let bytes = std::fs::read(&file).map_err(|err| fail(err.to_string()))?;

    with_engine(|engine| {
        let pdf = engine
            .pdfium
            .load_pdf_from_byte_vec(bytes, None)
            .map_err(|err| fail(describe_load_error(&err)))?;
        let pages = page_sizes(&pdf)?;
        let doc_id = format!("pdf-{}", engine.next_id);
        engine.next_id += 1;

        let info = DocumentInfo {
            doc_id: doc_id.clone(),
            uri: uri.clone(),
            page_count: pages.len() as u32,
            title: metadata(&pdf, PdfDocumentMetadataTagType::Title),
            author: metadata(&pdf, PdfDocumentMetadataTagType::Author),
            pages,
            outlines: outlines(&pdf),
        };
        PAGE_SIZES
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(doc_id.clone(), info.pages.clone());
        engine.documents.insert(
            doc_id,
            OpenDocument {
                pdf,
                uri,
                text: LruCache::new(TEXT_CACHE_PAGES),
            },
        );
        Ok(info)
    })
}

pub fn close(doc_id: &str) -> Result<()> {
    with_engine(|engine| {
        engine.renders.retain(|key| key.doc_id != doc_id);
        PAGE_SIZES
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(doc_id);
        engine
            .documents
            .remove(doc_id)
            .map(drop)
            .ok_or_else(|| EngineError::UnknownDocument(doc_id.to_owned()))
    })
}

pub fn page_layout(doc_id: &str, page_index: u32) -> Result<PageLayout> {
    with_engine(|engine| {
        let document = engine.document(doc_id)?;
        let text = document.page_text(page_index)?;
        let page = document.page(page_index)?;
        Ok(PageLayout {
            width_pt: page.width().value,
            height_pt: page.height().value,
            spans: text.spans(),
            links: links(&page)?,
        })
    })
}

/// Searches every page in order, stopping once `max_matches` is exceeded.
pub fn search(doc_id: &str, query: &str, max_matches: u32) -> Result<SearchResults> {
    with_engine(|engine| {
        let document = engine.document(doc_id)?;
        let limit = max_matches as usize;
        let mut matches = Vec::new();
        if !query.trim().is_empty() {
            for page_index in 0..document.page_count() {
                let wanted = limit + 1 - matches.len();
                let text = document.page_text(page_index)?;
                matches.extend(text.search(page_index, query, wanted));
                if matches.len() > limit {
                    break;
                }
            }
        }
        let truncated = matches.len() > limit;
        matches.truncate(limit);
        Ok(SearchResults { matches, truncated })
    })
}

/// Size of a page in logical points, without touching PDFium.
pub fn page_size(doc_id: &str, page_index: u32) -> Result<PageSize> {
    let documents = PAGE_SIZES.read().unwrap_or_else(PoisonError::into_inner);
    let pages = documents
        .get(doc_id)
        .ok_or_else(|| EngineError::UnknownDocument(doc_id.to_owned()))?;
    pages
        .get(page_index as usize)
        .cloned()
        .ok_or(EngineError::PageOutOfRange {
            page_index,
            page_count: pages.len() as u32,
        })
}

/// The scale nearest to `scale` at which the longer side of a page is a whole number of device
/// pixels. Zoom levels too close to differ on screen share it, and so share a bitmap.
pub fn whole_pixel_scale(size: &PageSize, scale: f32) -> f32 {
    let longest = size.width_pt.max(size.height_pt);
    (longest * scale).round().max(1.0) / longest
}

/// The scale a page is rendered at when `scale` is asked for: its [`whole_pixel_scale`], within
/// the largest bitmap allowed.
pub fn raster_scale(size: &PageSize, scale: f32) -> f32 {
    let limit = bitmap_scale_limit(size.width_pt, size.height_pt);
    whole_pixel_scale(size, scale.min(limit))
}

/// Renders a page at about `scale` device pixels per point (see [`raster_scale`]). Returns whether
/// the result was cached.
pub fn render_page(doc_id: &str, page_index: u32, scale: f32) -> Result<(Arc<RenderedPage>, bool)> {
    check_scale(scale)?;
    let size = page_size(doc_id, page_index)?;
    let scale = raster_scale(&size, scale);
    with_engine(|engine| {
        let key = RenderKey {
            doc_id: doc_id.to_owned(),
            page_index,
            scale_bits: scale.to_bits(),
        };
        if let Some(rendered) = engine.renders.get(&key) {
            return Ok((rendered, true));
        }
        let page = engine.document(doc_id)?.page(page_index)?;
        let area = Rect {
            x: 0.0,
            y: 0.0,
            width: size.width_pt,
            height: size.height_pt,
        };
        let image = render_area(&page, &area, scale)?;
        let rendered = Arc::new(RenderedPage {
            data_uri: image.data_uri,
            width_px: image.width,
            height_px: image.height,
            width_pt: size.width_pt,
            height_pt: size.height_pt,
            scale,
        });
        drop(page);
        let weight = rendered.data_uri.len();
        engine.renders.insert(key, rendered.clone(), weight);
        Ok((rendered, false))
    })
}

/// Renders only `area` (top-left page points) and extracts the text inside it.
pub fn crop_region(doc_id: &str, page_index: u32, area: Rect, scale: f32) -> Result<CroppedRegion> {
    check_scale(scale)?;
    if ![area.x, area.y, area.width, area.height]
        .iter()
        .all(|value| value.is_finite())
    {
        return Err(EngineError::InvalidArgument("region must be finite"));
    }
    with_engine(|engine| {
        let document = engine.document(doc_id)?;
        let text = document.page_text(page_index)?;
        let page = document.page(page_index)?;
        let bounds = Rect {
            x: 0.0,
            y: 0.0,
            width: page.width().value,
            height: page.height().value,
        };
        let rect = bounds
            .intersection(&area)
            .ok_or(EngineError::InvalidArgument(
                "region is empty or outside the page",
            ))?;
        let scale = scale.min(bitmap_scale_limit(rect.width, rect.height));
        let image = render_area(&page, &rect, scale)?;
        Ok(CroppedRegion {
            data_uri: image.data_uri,
            width_px: image.width,
            height_px: image.height,
            scale,
            rect,
            extracted_text: text.text_in(&rect),
            citation: format!("{}#page={}", document.uri, page_index + 1),
        })
    })
}

impl Engine {
    fn document(&mut self, doc_id: &str) -> Result<&mut OpenDocument> {
        self.documents
            .get_mut(doc_id)
            .ok_or_else(|| EngineError::UnknownDocument(doc_id.to_owned()))
    }
}

impl OpenDocument {
    fn page_count(&self) -> u32 {
        self.pdf.pages().len() as u32
    }

    fn page(&self, page_index: u32) -> Result<PdfPage<'_>> {
        let page_count = self.page_count();
        if page_index >= page_count {
            return Err(EngineError::PageOutOfRange {
                page_index,
                page_count,
            });
        }
        Ok(self.pdf.pages().get(page_index as i32)?)
    }

    fn page_text(&mut self, page_index: u32) -> Result<Arc<PageText>> {
        if let Some(text) = self.text.get(&page_index) {
            return Ok(text);
        }
        let text = Arc::new(extract_text(&self.page(page_index)?)?);
        self.text.insert(page_index, text.clone(), 1);
        Ok(text)
    }
}

/// Maps PDF user space (bottom-left origin, crop-box offset, unrotated) to the page as displayed
/// (top-left origin).
struct DisplayTransform {
    origin: (f32, f32),
    x_axis: (f32, f32),
    y_axis: (f32, f32),
}

impl DisplayTransform {
    fn of(page: &PdfPage) -> Result<Self> {
        let config = PdfRenderConfig::new().scale_page_by_factor(TRANSFORM_RESOLUTION);
        let sample = |x: f32, y: f32| -> Result<(f32, f32)> {
            let (x, y) = page.points_to_pixels(PdfPoints::new(x), PdfPoints::new(y), &config)?;
            Ok((
                x as f32 / TRANSFORM_RESOLUTION,
                y as f32 / TRANSFORM_RESOLUTION,
            ))
        };
        let origin = sample(0.0, 0.0)?;
        let axis = |end: (f32, f32)| {
            (
                (end.0 - origin.0) / TRANSFORM_BASELINE_PT,
                (end.1 - origin.1) / TRANSFORM_BASELINE_PT,
            )
        };
        Ok(Self {
            origin,
            x_axis: axis(sample(TRANSFORM_BASELINE_PT, 0.0)?),
            y_axis: axis(sample(0.0, TRANSFORM_BASELINE_PT)?),
        })
    }

    fn point(&self, x: f32, y: f32) -> (f32, f32) {
        (
            self.origin.0 + x * self.x_axis.0 + y * self.y_axis.0,
            self.origin.1 + x * self.x_axis.1 + y * self.y_axis.1,
        )
    }

    fn rect(&self, rect: &PdfRect) -> Rect {
        Rect::from_corners(
            self.point(rect.left().value, rect.top().value),
            self.point(rect.right().value, rect.bottom().value),
        )
    }
}

fn extract_text(page: &PdfPage) -> Result<PageText> {
    let transform = DisplayTransform::of(page)?;
    let source = page.text()?;
    let mut text = PageText::default();
    // PDFium reports characters beyond the BMP (mathematical italics, rare ideographs) as two
    // surrogate code units with the same box.
    let mut high_surrogate = None;
    for ch in source.chars().iter() {
        let value = ch.unicode_value();
        if (0xD800..0xDC00).contains(&value) {
            high_surrogate = Some(value);
            continue;
        }
        let code_point = match high_surrogate.take() {
            Some(high) if (0xDC00..0xE000).contains(&value) => {
                0x10000 + ((high - 0xD800) << 10) + (value - 0xDC00)
            }
            _ => value,
        };
        if let Some(code_point) = char::from_u32(code_point) {
            let bounds = ch.loose_bounds().unwrap_or(PdfRect::ZERO);
            text.push(code_point, transform.rect(&bounds));
        }
    }
    Ok(text)
}

fn links(page: &PdfPage) -> Result<Vec<PdfLink>> {
    let transform = DisplayTransform::of(page)?;
    Ok(page
        .links()
        .iter()
        .filter_map(|link| {
            let target = target(link.destination(), link.action())?;
            let rect = transform.rect(&link.rect().ok()?);
            (!rect.is_empty()).then_some(PdfLink { rect, target })
        })
        .collect())
}

fn target(destination: Option<PdfDestination>, action: Option<PdfAction>) -> Option<LinkTarget> {
    if let Some(page_index) = destination.and_then(|destination| destination.page_index().ok()) {
        return Some(LinkTarget::Page {
            page_index: page_index as u32,
        });
    }
    let uri = action?.as_uri_action()?.uri().ok()?;
    Some(LinkTarget::Uri { uri })
}

fn outlines(pdf: &PdfDocument) -> Vec<TocNode> {
    pdf.bookmarks().root().map_or_else(Vec::new, |root| {
        iter::once(root.clone())
            .chain(root.iter_siblings())
            .map(|bookmark| toc_node(&bookmark, 0))
            .collect()
    })
}

fn toc_node(bookmark: &PdfBookmark, depth: usize) -> TocNode {
    let (page_index, uri) = match target(bookmark.destination(), bookmark.action()) {
        Some(LinkTarget::Page { page_index }) => (Some(page_index), None),
        Some(LinkTarget::Uri { uri }) => (None, Some(uri)),
        None => (None, None),
    };
    // Malformed outlines can contain cycles.
    let children = if depth < MAX_OUTLINE_DEPTH {
        bookmark
            .iter_direct_children()
            .map(|child| toc_node(&child, depth + 1))
            .collect()
    } else {
        Vec::new()
    };
    TocNode {
        title: bookmark.title().unwrap_or_default(),
        page_index,
        uri,
        children,
    }
}

fn page_sizes(pdf: &PdfDocument) -> Result<Vec<PageSize>> {
    (0..pdf.pages().len())
        .map(|index| {
            let size = pdf.pages().page_size(index)?;
            Ok(PageSize {
                index: index as u32,
                width_pt: size.width().value,
                height_pt: size.height().value,
            })
        })
        .collect()
}

fn metadata(pdf: &PdfDocument, tag: PdfDocumentMetadataTagType) -> Option<String> {
    let tag = pdf.metadata().get(tag)?;
    let value = tag.value().trim();
    (!value.is_empty()).then(|| value.to_owned())
}

struct RenderedImage {
    data_uri: String,
    width: u32,
    height: u32,
}

fn bitmap_scale_limit(width_pt: f32, height_pt: f32) -> f32 {
    (MAX_BITMAP_PIXELS / (width_pt * height_pt)).sqrt()
}

fn render_area(page: &PdfPage, area: &Rect, scale: f32) -> Result<RenderedImage> {
    let left = (area.x * scale).floor() as i32;
    let top = (area.y * scale).floor() as i32;
    let width = ((area.width * scale).round() as i32).max(1);
    let height = ((area.height * scale).round() as i32).max(1);

    let mut bitmap = PdfBitmap::empty(width, height, PdfBitmapFormat::BGR)?;
    let config = PdfRenderConfig::new()
        .set_format(PdfBitmapFormat::BGR)
        .set_reverse_byte_order(true)
        .scale_page_by_factor(scale)
        .set_origin(-left, -top);
    page.render_into_bitmap_with_config(&mut bitmap, &config)?;

    let pixels = bitmap.as_raw_bytes();
    // PDFium pads each row to a multiple of four bytes.
    let stride = pixels.len() / height as usize;
    let rgb = pixels
        .chunks(stride)
        .map(|row| &row[..width as usize * 3])
        .collect::<Vec<_>>()
        .concat();
    let (width, height) = (width as u32, height as u32);
    Ok(RenderedImage {
        data_uri: png_data_uri(&rgb, width, height)?,
        width,
        height,
    })
}

fn png_data_uri(rgb: &[u8], width: u32, height: u32) -> Result<String> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    encoder
        .write_header()
        .and_then(|mut writer| writer.write_image_data(rgb))
        .map_err(|err| EngineError::Pdfium(format!("PNG encoding failed: {err}")))?;
    Ok(format!(
        "data:image/png;base64,{}",
        BASE64_STANDARD.encode(bytes)
    ))
}

fn check_scale(scale: f32) -> Result<()> {
    if scale.is_finite() && scale > 0.0 {
        Ok(())
    } else {
        Err(EngineError::InvalidArgument(
            "scale must be a positive number",
        ))
    }
}

fn file_uri(path: &Path) -> Option<String> {
    Url::from_file_path(path).ok().map(String::from)
}

fn describe_load_error(err: &PdfiumError) -> String {
    match err {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::FormatError) => {
            "not a valid PDF".into()
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            "the document is password protected".into()
        }
        other => other.to_string(),
    }
}
