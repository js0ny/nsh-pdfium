use std::sync::atomic::{AtomicU32, Ordering};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use nsh_pdfium::{
    DocumentInfo, EngineError, LatestSearch, LinkTarget, PageLayout, Rect, close, crop_region,
    open, page_layout, png_data_uri, render_page, search,
};

const SAMPLE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/example/sample.pdf");

struct Bitmap {
    width: u32,
    rgb: Vec<u8>,
}

impl Bitmap {
    fn decode(data_uri: &str) -> Self {
        let encoded = data_uri.strip_prefix("data:image/png;base64,").unwrap();
        let bytes = BASE64_STANDARD.decode(encoded).unwrap();
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        let mut rgb = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut rgb).unwrap();
        Self {
            width: info.width,
            rgb,
        }
    }

    /// Bounding box of the non-white pixels, in page points.
    fn ink(&self, scale: f32) -> Rect {
        let mut corners = ((f32::MAX, f32::MAX), (0.0_f32, 0.0_f32));
        for (index, pixel) in self.rgb.as_chunks::<3>().0.iter().enumerate() {
            if pixel.iter().any(|channel| *channel < 128) {
                let x = (index as u32 % self.width) as f32;
                let y = (index as u32 / self.width) as f32;
                corners.0 = (corners.0.0.min(x), corners.0.1.min(y));
                corners.1 = (corners.1.0.max(x + 1.0), corners.1.1.max(y + 1.0));
            }
        }
        let point = |(x, y): (f32, f32)| (x / scale, y / scale);
        Rect::from_corners(point(corners.0), point(corners.1))
    }
}

/// Opens a one-page PDF assembled by hand, for features the sample's generator cannot express.
fn open_generated(page_attributes: &str, text_operators: &str, to_unicode: &str) -> DocumentInfo {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let content = format!("BT /F1 24 Tf {text_operators} ET");
    let pdf = format!(
        "%PDF-1.4\n\
         1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj\n\
         2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj\n\
         3 0 obj <</Type/Page/Parent 2 0 R{page_attributes}/Contents 4 0 R\
         /Resources<</Font<</F1 5 0 R>>>>>> endobj\n\
         4 0 obj <</Length {}>> stream\n{content}\nendstream endobj\n\
         5 0 obj <</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 6 0 R>> endobj\n\
         6 0 obj <</Length {}>> stream\n{to_unicode}\nendstream endobj\n\
         trailer <</Root 1 0 R>>\n%%EOF\n",
        content.len(),
        to_unicode.len()
    );
    let path = std::env::temp_dir().join(format!(
        "nsh-pdfium-{}-{}.pdf",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::write(&path, pdf).unwrap();
    let info = open(path.to_str().unwrap()).unwrap();
    std::fs::remove_file(&path).unwrap();
    info
}

fn line(layout: &PageLayout, number: u32) -> String {
    let words: Vec<_> = layout
        .spans
        .iter()
        .filter(|span| span.line == number)
        .map(|span| span.text.as_str())
        .collect();
    words.join(" ")
}

fn encloses(outer: &Rect, inner: &Rect, slack: f32) -> bool {
    inner.x >= outer.x - slack
        && inner.y >= outer.y - slack
        && inner.right() <= outer.right() + slack
        && inner.bottom() <= outer.bottom() + slack
}

#[test]
fn opens_with_metadata_and_nested_outline() {
    let info = open(SAMPLE).unwrap();
    assert_eq!(info.page_count, 3);
    assert_eq!(
        info.title.as_deref(),
        Some("Structured Documents, Native Views")
    );
    assert_eq!(info.author.as_deref(), Some("nsh-pdf"));
    assert!(info.uri.starts_with("file:///") && info.uri.ends_with("/example/sample.pdf"));
    assert!((info.pages[0].width_pt - 595.28).abs() < 0.1);
    assert!((info.pages[0].height_pt - 841.89).abs() < 0.1);

    let outline: Vec<_> = info
        .outlines
        .iter()
        .map(|node| {
            let children: Vec<_> = node
                .children
                .iter()
                .map(|child| (child.title.as_str(), child.page_index))
                .collect();
            (node.title.as_str(), node.page_index, children)
        })
        .collect();
    assert_eq!(
        outline,
        [
            ("Introduction", Some(0), vec![("Reading geometry", Some(0))]),
            ("Pipeline", Some(1), vec![("Figure 1", Some(1))]),
            ("Search and citation", Some(2), vec![("CJK text", Some(2))]),
        ]
    );

    let reopened = open(&info.uri).unwrap();
    assert_ne!(reopened.doc_id, info.doc_id);
    close(&reopened.doc_id).unwrap();
    close(&info.doc_id).unwrap();
    assert_eq!(
        page_layout(&info.doc_id, 0),
        Err(EngineError::UnknownDocument(info.doc_id.clone()))
    );
    assert!(close(&info.doc_id).is_err());
}

#[test]
fn extracts_spans_and_links_in_display_points() {
    let info = open(SAMPLE).unwrap();
    let layout = page_layout(&info.doc_id, 0).unwrap();
    assert_eq!(line(&layout, 0), "Structured Documents, Native Views");

    let first = &layout.spans[0];
    assert!(first.space_after);
    assert!((first.rect.x - 64.0).abs() < 2.0, "{first:?}");
    // The generator puts the 24 pt heading's baseline 96 pt below the top edge.
    assert!(
        first.rect.y < 96.0 && first.rect.y > 66.0 && first.rect.bottom() >= 96.0,
        "{first:?}"
    );

    let targets: Vec<_> = layout.links.iter().map(|link| &link.target).collect();
    assert_eq!(
        targets,
        [
            &LinkTarget::Page { page_index: 1 },
            &LinkTarget::Uri {
                uri: "https://pdfium.googlesource.com/pdfium/".into()
            },
        ]
    );
    let jump = layout
        .spans
        .iter()
        .find(|span| span.text == "Jump")
        .unwrap();
    assert!(encloses(&layout.links[0].rect, &jump.rect, 2.0));
    close(&info.doc_id).unwrap();
}

#[test]
fn searches_across_lines_pages_and_scripts() {
    let info = open(SAMPLE).unwrap();
    let find = |query: &str, limit| search(&info.doc_id, query, limit).unwrap();

    let wrapped = find("BOUNDING box", 10);
    assert!(!wrapped.truncated);
    let summary: Vec<_> = wrapped
        .matches
        .iter()
        .map(|found| (found.page_index, found.rects.len()))
        .collect();
    assert_eq!(summary, [(0, 1), (2, 2)]);
    assert!(wrapped.matches[0].excerpt.contains("a bounding box in"));

    let cjk = find("每个词时，都能", 10);
    assert_eq!(cjk.matches.len(), 1);
    assert_eq!(cjk.matches[0].rects.len(), 2);

    let limited = find("the", 2);
    assert_eq!(limited.matches.len(), 2);
    assert!(limited.truncated);
    assert!(find("absent phrase", 10).matches.is_empty());
    assert!(find("  ", 10).matches.is_empty());
    close(&info.doc_id).unwrap();
}

#[test]
fn a_newer_search_ends_the_one_before() {
    let info = open(SAMPLE).unwrap();
    let first = LatestSearch::begin(&info.doc_id).unwrap();
    assert_eq!(first.run("bounding box", 10).unwrap().matches.len(), 2);
    let second = LatestSearch::begin(&info.doc_id).unwrap();
    assert_eq!(first.run("bounding box", 10), Err(EngineError::Superseded));
    assert_eq!(second.run("bounding box", 10).unwrap().matches.len(), 2);
    close(&info.doc_id).unwrap();
}

#[test]
fn follows_links_that_hold_a_goto_action() {
    let info = open_generated(
        "/MediaBox[0 0 200 200]/Annots[<</Type/Annot/Subtype/Link/Rect[10 10 60 30]\
         /A<</S/GoTo/D[3 0 R/XYZ 0 100 0]>>>>]",
        "50 100 Td (Go) Tj",
        "",
    );
    let links = page_layout(&info.doc_id, 0).unwrap().links;
    assert_eq!(links.len(), 1);
    assert_eq!(links[0].target, LinkTarget::Page { page_index: 0 });
    close(&info.doc_id).unwrap();
}

#[test]
fn renders_at_device_scale_and_caches() {
    let info = open(SAMPLE).unwrap();
    let (first, cached) = render_page(&info.doc_id, 0, 2.0).unwrap();
    assert!(!cached);
    assert_eq!((first.bitmap.width, first.bitmap.height), (1191, 1684));
    assert!((first.scale - 2.0).abs() < 1e-3);
    assert_eq!(first.bitmap.rgba.len(), 1191 * 1684 * 4);
    assert!(
        first
            .bitmap
            .rgba
            .as_chunks::<4>()
            .0
            .iter()
            .all(|pixel| pixel[3] == 255)
    );

    let (again, cached) = render_page(&info.doc_id, 0, 2.0).unwrap();
    assert!(cached);
    assert_eq!(first, again);
    assert!(!render_page(&info.doc_id, 0, 1.0).unwrap().1);

    // A change of zoom too small to add a pixel shares the bitmap; a visible one does not.
    assert!(render_page(&info.doc_id, 0, 2.0003).unwrap().1);
    let (odd, cached) = render_page(&info.doc_id, 0, 1.37).unwrap();
    assert!(!cached);
    assert_eq!((odd.bitmap.width, odd.bitmap.height), (815, 1153));

    let (huge, _) = render_page(&info.doc_id, 0, 100.0).unwrap();
    assert!(huge.scale < 100.0);
    assert!(huge.bitmap.width * huge.bitmap.height < 41_000_000);

    for scale in [0.0, -1.0, f32::NAN, f32::INFINITY] {
        assert!(render_page(&info.doc_id, 0, scale).is_err());
    }
    assert_eq!(
        render_page(&info.doc_id, 3, 1.0),
        Err(EngineError::PageOutOfRange {
            page_index: 3,
            page_count: 3
        })
    );
    close(&info.doc_id).unwrap();
}

#[test]
fn crops_a_figure_with_its_labels() {
    let info = open(SAMPLE).unwrap();
    let area = Rect {
        x: 60.0,
        y: 841.89 - 594.0,
        width: 302.0,
        height: 56.0,
    };
    let crop = crop_region(&info.doc_id, 1, area, 3.0).unwrap();
    assert_eq!((crop.width_px, crop.height_px), (906, 168));
    assert_eq!(
        crop.extracted_text.split_whitespace().collect::<Vec<_>>(),
        ["Parse", "Extract"]
    );
    assert!(crop.citation.ends_with("/example/sample.pdf#page=2"));
    let figure = Bitmap::decode(&crop.data_uri);
    assert!(figure.ink(3.0).width > 250.0);
    let inside_box = (30 * figure.width as usize + 60) * 3;
    assert_eq!(figure.rgb[inside_box..inside_box + 3], [0xCC, 0xFB, 0xF1]);

    let overflowing = Rect {
        x: 500.0,
        width: 1000.0,
        ..area
    };
    let clamped = crop_region(&info.doc_id, 1, overflowing, 1.0).unwrap();
    assert!((clamped.rect.right() - 595.28).abs() < 0.1);

    let outside = Rect { x: 900.0, ..area };
    assert!(crop_region(&info.doc_id, 1, outside, 1.0).is_err());
    close(&info.doc_id).unwrap();
}

#[test]
fn text_boxes_follow_crop_boxes_and_page_rotation() {
    for rotation in [0, 90, 180, 270] {
        let page_attributes =
            format!("/MediaBox[0 0 600 800]/CropBox[100 200 500 500]/Rotate {rotation}");
        let info = open_generated(&page_attributes, "150 300 Td (Rotated) Tj", "");

        let size = (info.pages[0].width_pt, info.pages[0].height_pt);
        let expected = if rotation % 180 == 0 {
            (400.0, 300.0)
        } else {
            (300.0, 400.0)
        };
        assert_eq!(size, expected);

        let word = page_layout(&info.doc_id, 0).unwrap().spans.remove(0);
        assert_eq!(word.text, "Rotated");
        let (render, _) = render_page(&info.doc_id, 0, 2.0).unwrap();
        let ink = Bitmap::decode(&png_data_uri(&render.bitmap).unwrap()).ink(2.0);
        assert!(
            encloses(&word.rect, &ink, 1.0),
            "rotation {rotation}: {:?} does not enclose {ink:?}",
            word.rect
        );
        assert!(ink.width * ink.height > 0.4 * word.rect.width * word.rect.height);

        let crop = crop_region(&info.doc_id, 0, word.rect, 2.0).unwrap();
        assert_eq!(crop.extracted_text, "Rotated");
        assert!(Bitmap::decode(&crop.data_uri).ink(2.0).width >= ink.width - 1.0);
        close(&info.doc_id).unwrap();
    }
}

#[test]
fn extracts_characters_beyond_the_basic_multilingual_plane() {
    let to_unicode = "1 begincodespacerange <00> <FF> endcodespacerange \
                      1 beginbfchar <41> <D835DC65> endbfchar";
    let info = open_generated("/MediaBox[0 0 200 200]", "50 100 Td (A=1) Tj", to_unicode);
    let spans = page_layout(&info.doc_id, 0).unwrap().spans;
    assert_eq!(spans[0].text, "𝑥=1");
    let matches = search(&info.doc_id, "𝑥", 10).unwrap().matches;
    assert!(matches[0].rects[0].width > 10.0);
    close(&info.doc_id).unwrap();
}

#[test]
fn reports_unreadable_files_without_panicking() {
    let missing = open("/no/such/file.pdf").unwrap_err().to_string();
    assert!(missing.contains("/no/such/file.pdf"), "{missing}");
    let not_pdf = open(concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml")).unwrap_err();
    assert!(not_pdf.to_string().contains("not a valid PDF"), "{not_pdf}");
    assert!(open(env!("CARGO_MANIFEST_DIR")).is_err());
    assert!(open("").is_err());
}
