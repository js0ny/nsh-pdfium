mod cache;
pub mod engine;
mod text;
pub mod types;

use nsh_core::element::ImageSrc;
use nsh_core::prelude::*;
use serde::Serialize;

pub use crate::engine::{EngineError, close, crop_region, open, page_layout, render_page, search};
pub use crate::types::*;

#[native_module("nsh-pdf")]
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
struct RenderPayload<'a> {
    #[serde(flatten)]
    page: &'a RenderedPage,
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

/// Structured PDF access for TSX. Coordinates are logical page points from the top-left corner,
/// page indices are zero-based, and every method returns JSON: `{ ok: true, ... }` or
/// `{ ok: false, error }`.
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
    /// `{ ok, matches: [{ page_index, text, excerpt, rects }], truncated }`.
    pub fn search_json(doc_id: String, query: String, max_matches: Option<u32>) -> String {
        respond(search(
            &doc_id,
            &query,
            max_matches.unwrap_or(engine::DEFAULT_MAX_MATCHES),
        ))
    }

    /// Renders a page at `scale` device pixels per point (multiply zoom by `pixelRatio()`):
    /// `{ ok, data_uri, width_px, height_px, width_pt, height_pt, scale, cached }`.
    pub fn render_page_json(doc_id: String, page_index: u32, scale: f32) -> String {
        match render_page(&doc_id, page_index, scale) {
            Ok((page, cached)) => respond(Ok(RenderPayload {
                page: &page,
                cached,
            })),
            Err(err) => respond::<Closed>(Err(err)),
        }
    }

    /// Crops a region to PNG with the text inside it:
    /// `{ ok, data_uri, width_px, height_px, scale, rect, extracted_text, citation }`.
    pub fn crop_region_json(
        doc_id: String,
        page_index: u32,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        scale: f32,
    ) -> String {
        let area = Rect {
            x,
            y,
            width: w,
            height: h,
        };
        respond(crop_region(&doc_id, page_index, area, scale))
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

/// A page at its logical size, rendered for the screen's pixel density without passing the bitmap
/// through JavaScript.
#[component]
pub fn PdfPage(props: PdfPageProps, _cx: Scope<NoEvent>) -> impl IntoElement {
    let PdfPageProps {
        doc_id,
        page_index,
        zoom,
    } = props;

    view().child(dynamic(move || {
        let zoom = zoom.get();
        match render_page(
            doc_id.get().as_str(),
            page_index.get(),
            zoom * pixel_ratio(),
        ) {
            Ok((page, _)) => {
                let (width, height) = (px(page.width_pt * zoom), px(page.height_pt * zoom));
                image(ImageSrc::from(page.data_uri.clone()).size(Size::new(width, height)))
                    .w(width)
                    .h(height)
                    .flex_none()
                    .into_element()
            }
            Err(err) => text(err.to_string()).into_element(),
        }
    }))
}
