mod cache;
pub mod engine;
mod text;
pub mod types;

use std::sync::Arc;
use std::time::Duration;

use nsh_core::element::ImageSrc;
use nsh_core::prelude::*;
use serde::Serialize;
use tokio::sync::Semaphore;

pub use crate::engine::{
    EngineError, LatestSearch, close, crop_region, open, page_layout, page_size, png_data_uri,
    raster_scale, render_page, search, whole_pixel_scale,
};
pub use crate::types::*;

#[native_module("nsh-pdfium")]
fn native(registry: &mut Registry) {
    registry.module::<PdfDocument>();
    registry.register::<PdfPage>();
}

#[derive(Serialize)]
struct OkPayload<T> {
    ok: bool,
    #[serde(flatten)]
    value: T,
}

#[derive(Serialize)]
struct ErrPayload {
    ok: bool,
    error: String,
}

#[derive(Serialize)]
struct RenderPayload {
    data_uri: String,
    width_px: u32,
    height_px: u32,
    width_pt: f32,
    height_pt: f32,
    scale: f32,
    cached: bool,
}

#[derive(Serialize)]
struct Closed {}

fn respond<T: Serialize>(result: Result<T, EngineError>) -> String {
    let payload = match result {
        Ok(value) => serde_json::to_string(&OkPayload { ok: true, value }),
        Err(err) => serde_json::to_string(&ErrPayload {
            ok: false,
            error: err.to_string(),
        }),
    };
    payload.unwrap_or_else(|err| {
        serde_json::json!({ "ok": false, "error": err.to_string() }).to_string()
    })
}

/// [`respond`]s from a background thread, so that the UI does not wait for PDFium.
async fn respond_later<T: Serialize + 'static>(
    run: impl FnOnce() -> Result<T, EngineError> + Send + 'static,
) -> Result<String, String> {
    blocking(move || respond(run()))
        .await
        .map_err(|err| err.to_string())
}

/// Structured PDF access for TSX. Coordinates are logical page points from the top-left corner,
/// page indices are zero-based, and every method returns JSON: `{ ok: true, ... }` or
/// `{ ok: false, error }`. Searching and cropping answer with a promise of it.
#[module]
pub struct PdfDocument;

#[module]
impl PdfDocument {
    /// Opens a path or `file://` URI and keeps it parsed until closed:
    /// `{ ok, doc_id, uri, page_count, title?, author?, pages, outlines }`.
    pub fn open_json(path: String) -> String {
        respond(open(&path))
    }

    /// Releases a document and its cached renders: `{ ok }`.
    pub fn close_json(doc_id: String) -> String {
        respond(close(&doc_id).map(|()| Closed {}))
    }

    /// Word boxes and links of a page: `{ ok, width_pt, height_pt, spans, links }`.
    pub fn page_layout_json(doc_id: String, page_index: u32) -> String {
        respond(page_layout(&doc_id, page_index))
    }

    /// Case-insensitive full-document search (200 matches by default):
    /// `{ ok, matches: [{ page_index, text, excerpt, rects }], truncated }`. A newer search of the
    /// same document ends this one with an error.
    pub async fn search_json(
        doc_id: String,
        query: String,
        max_matches: Option<u32>,
    ) -> Result<String, String> {
        // Begun before leaving this thread, where calls still come in order.
        let search = LatestSearch::begin(&doc_id);
        let max_matches = max_matches.unwrap_or(engine::DEFAULT_MAX_MATCHES);
        respond_later(move || search?.run(&query, max_matches)).await
    }

    /// Renders a page at about `scale` device pixels per point (multiply zoom by `pixelRatio()`);
    /// `scale` in the result is the one used:
    /// `{ ok, data_uri, width_px, height_px, width_pt, height_pt, scale, cached }`.
    pub fn render_page_json(doc_id: String, page_index: u32, scale: f32) -> String {
        respond(
            render_page(&doc_id, page_index, scale).and_then(|(page, cached)| {
                Ok(RenderPayload {
                    data_uri: png_data_uri(&page.bitmap)?,
                    width_px: page.bitmap.width,
                    height_px: page.bitmap.height,
                    width_pt: page.width_pt,
                    height_pt: page.height_pt,
                    scale: page.scale,
                    cached,
                })
            }),
        )
    }

    /// Crops a region to PNG with the text inside it:
    /// `{ ok, data_uri, width_px, height_px, scale, rect, extracted_text, citation }`.
    pub async fn crop_region_json(
        doc_id: String,
        page_index: u32,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        scale: f32,
    ) -> Result<String, String> {
        let area = Rect {
            x,
            y,
            width: w,
            height: h,
        };
        respond_later(move || crop_region(&doc_id, page_index, area, scale)).await
    }
}

/// Props for the native [`PdfPage`] component.
#[derive(Debug, Clone, PartialEq, Props)]
pub struct PdfPageProps {
    /// Handle returned by `PdfDocument.openJson`.
    pub doc_id: Prop<SharedString>,
    /// Zero-based page index.
    pub page_index: Prop<u32>,
    /// Logical points on screen per page point.
    #[prop(default = 1.0)]
    pub zoom: Prop<f32>,
}

/// How long the zoom has to rest before a page that already shows a bitmap is rendered again.
const ZOOM_SETTLE: Duration = Duration::from_millis(120);

/// Pages take turns before they reach PDFium's lock, so one that is unmounted or zoomed again
/// while it waits drops out of the queue instead of being rendered for nothing.
static RENDER_TURN: Semaphore = Semaphore::const_new(1);

#[derive(Debug, Clone, PartialEq)]
struct RasterKey {
    doc_id: SharedString,
    page_index: u32,
    scale: f32,
}

#[derive(Debug, Clone, PartialEq)]
struct Raster {
    key: RasterKey,
    image: ImageSrc,
}

/// Shares a cached page's pixels with the image that shows them.
struct PagePixels(Arc<RenderedPage>);

impl AsRef<[u8]> for PagePixels {
    fn as_ref(&self) -> &[u8] {
        &self.0.bitmap.rgba
    }
}

async fn rasterise(key: &RasterKey) -> Result<ImageSrc, String> {
    let _turn = RENDER_TURN.acquire().await.map_err(|err| err.to_string())?;
    let RasterKey {
        doc_id,
        page_index,
        scale,
    } = key.clone();
    let (page, _) = blocking(move || render_page(doc_id.as_str(), page_index, scale))
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| err.to_string())?;
    let (width, height) = (page.bitmap.width, page.bitmap.height);
    Ok(ImageSrc::rgba(width, height, PagePixels(page)))
}

/// A page laid out at `zoom` to the nearest device pixel, rendered in the background for the screen's pixel density
/// without passing the bitmap through JavaScript. While the zoom changes the current bitmap is
/// stretched, and it stays until its sharp replacement is ready to be drawn.
#[component]
pub fn PdfPage(props: PdfPageProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    let PdfPageProps {
        doc_id,
        page_index,
        zoom,
    } = props;

    let size = computed(move || page_size(doc_id.get().as_str(), page_index.get()));
    let wanted = computed(move || {
        let size = size.get().ok()?;
        Some(RasterKey {
            doc_id: doc_id.get(),
            page_index: page_index.get(),
            scale: raster_scale(&size, zoom.get() * pixel_ratio()),
        })
    });
    let rasters = signal(Vec::<Raster>::new());
    let of_page = move |raster: &Raster| {
        raster.key.page_index == page_index.get() && raster.key.doc_id == doc_id.get()
    };

    let render = resource(
        move || wanted.get(),
        move |key: RasterKey, _| {
            let refining = untracked(|| rasters.get().iter().any(of_page));
            async move {
                if refining {
                    timer(ZOOM_SETTLE).await;
                }
                let image = rasterise(&key).await?;
                rasters.update(|rasters| {
                    rasters.retain(|shown| {
                        shown.key.page_index == key.page_index && shown.key.doc_id == key.doc_id
                    });
                    rasters.truncate(1);
                    if rasters.first().is_none_or(|shown| shown.key != key) {
                        rasters.push(Raster { key, image });
                    }
                });
                Ok::<_, String>(())
            }
        },
    );

    // Rounded as the bitmap is: one pixel of difference would blur the whole page.
    let side = move |points: fn(&PageSize) -> f32| {
        size.get().map_or(px(0.0), |size| {
            let ratio = pixel_ratio();
            let scale = whole_pixel_scale(&size, zoom.get() * ratio);
            px((points(&size) * scale).round() / ratio)
        })
    };
    let width = move || side(|size| size.width_pt);
    let height = move || side(|size| size.height_pt);

    view()
        .flex_none()
        .w(width)
        .h(height)
        .child(each(
            move || {
                rasters
                    .get()
                    .into_iter()
                    .filter(of_page)
                    .collect::<Vec<_>>()
            },
            |raster: &Raster| {
                let key = &raster.key;
                (key.doc_id.clone(), key.page_index, key.scale.to_bits())
            },
            move |raster, _| {
                image(move || raster.get().image)
                    .absolute()
                    .top(px(0.0))
                    .left(px(0.0))
                    .w(width)
                    .h(height)
                    .on_load(move |_: &Size<DevicePixels>| {
                        let loaded = raster.get().key;
                        rasters.update(|rasters| {
                            if let Some(index) = rasters.iter().position(|r| r.key == loaded) {
                                rasters.drain(..index);
                            }
                        });
                    })
            },
        ))
        .child(dynamic(move || {
            let error = size.get().err().map(|err| err.to_string());
            match error.or_else(|| render.error()) {
                Some(error) => text(error).into_element(),
                None => view().absolute().into_element(),
            }
        }))
}
