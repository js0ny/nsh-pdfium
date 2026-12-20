use std::fmt;

use serde::Serialize;

/// A rectangle in logical page points, measured from the top-left corner of the page as displayed.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl Rect {
    pub fn from_corners((x0, y0): (f32, f32), (x1, y1): (f32, f32)) -> Self {
        Self {
            x: x0.min(x1),
            y: y0.min(y1),
            width: (x1 - x0).abs(),
            height: (y1 - y0).abs(),
        }
    }

    pub fn right(&self) -> f32 {
        self.x + self.width
    }

    pub fn bottom(&self) -> f32 {
        self.y + self.height
    }

    pub fn is_empty(&self) -> bool {
        self.width <= 0.0 || self.height <= 0.0
    }

    pub fn union(&self, other: &Self) -> Self {
        Self::from_corners(
            (self.x.min(other.x), self.y.min(other.y)),
            (
                self.right().max(other.right()),
                self.bottom().max(other.bottom()),
            ),
        )
    }

    pub fn intersection(&self, other: &Self) -> Option<Self> {
        let (left, top) = (self.x.max(other.x), self.y.max(other.y));
        let (right, bottom) = (
            self.right().min(other.right()),
            self.bottom().min(other.bottom()),
        );
        (right > left && bottom > top).then(|| Self::from_corners((left, top), (right, bottom)))
    }

    pub fn contains_centre_of(&self, other: &Self) -> bool {
        let (cx, cy) = (other.x + other.width / 2.0, other.y + other.height / 2.0);
        (self.x..=self.right()).contains(&cx) && (self.y..=self.bottom()).contains(&cy)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PageSize {
    pub index: u32,
    pub width_pt: f32,
    pub height_pt: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TocNode {
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_index: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    pub children: Vec<TocNode>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct DocumentInfo {
    pub doc_id: String,
    /// Canonical `file://` URI of the document, ready for `#page=N` citations.
    pub uri: String,
    pub page_count: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub pages: Vec<PageSize>,
    pub outlines: Vec<TocNode>,
}

/// A word, or a single ideograph in scripts written without spaces.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TextSpan {
    pub text: String,
    #[serde(flatten)]
    pub rect: Rect,
    /// Zero-based line number within the page, in reading order.
    pub line: u32,
    /// Whether a space separates this span from the next one on the same line.
    pub space_after: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LinkTarget {
    Page { page_index: u32 },
    Uri { uri: String },
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PdfLink {
    #[serde(flatten)]
    pub rect: Rect,
    #[serde(flatten)]
    pub target: LinkTarget,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PageLayout {
    pub width_pt: f32,
    pub height_pt: f32,
    pub spans: Vec<TextSpan>,
    pub links: Vec<PdfLink>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SearchMatch {
    pub page_index: u32,
    pub text: String,
    pub excerpt: String,
    /// One rectangle per line the match covers.
    pub rects: Vec<Rect>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SearchResults {
    pub matches: Vec<SearchMatch>,
    /// Whether the search stopped at the match limit.
    pub truncated: bool,
}

/// Opaque RGBA pixels, rows top to bottom without padding.
#[derive(Clone, PartialEq)]
pub struct Bitmap {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

impl fmt::Debug for Bitmap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Bitmap({}x{})", self.width, self.height)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RenderedPage {
    pub bitmap: Bitmap,
    pub width_pt: f32,
    pub height_pt: f32,
    /// Effective scale: lower than requested when the bitmap would exceed the size limit.
    pub scale: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CroppedRegion {
    pub data_uri: String,
    pub width_px: u32,
    pub height_px: u32,
    pub scale: f32,
    /// The cropped area, after clamping to the page.
    pub rect: Rect,
    pub extracted_text: String,
    /// `file://…#page=N` citation for the source page (one-based).
    pub citation: String,
}
