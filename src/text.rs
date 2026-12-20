use crate::types::{Rect, SearchMatch, TextSpan};

const EXCERPT_CONTEXT_CHARS: usize = 48;

/// PDFium reports a hyphen that splits a word across lines as this control character.
const LINE_BREAK_HYPHEN: char = '\u{2}';

#[derive(Debug, Clone, Copy)]
pub struct Glyph {
    pub ch: char,
    /// `None` for whitespace, whose reported boxes are unreliable.
    pub rect: Option<Rect>,
    hyphenates: bool,
}

/// The characters of a page in reading order, with display-space boxes.
#[derive(Debug, Default)]
pub struct PageText {
    glyphs: Vec<Glyph>,
}

impl PageText {
    pub fn push(&mut self, ch: char, rect: Rect) {
        let hyphenates = ch == LINE_BREAK_HYPHEN;
        let ch = if hyphenates { '-' } else { ch };
        if ch == '\r' || ch == '\0' {
            return;
        }
        self.glyphs.push(Glyph {
            ch,
            rect: (!ch.is_whitespace()).then_some(rect),
            hyphenates,
        });
    }

    pub fn spans(&self) -> Vec<TextSpan> {
        let mut spans: Vec<TextSpan> = Vec::new();
        let mut line = 0;
        let mut joins_previous = false;
        for glyph in &self.glyphs {
            let Some(rect) = glyph.rect else {
                joins_previous = false;
                if glyph.ch == '\n' {
                    line += 1;
                } else if let Some(last) = spans.last_mut().filter(|last| last.line == line) {
                    last.space_after = true;
                }
                continue;
            };
            let ideograph = is_ideograph(glyph.ch);
            match spans.last_mut() {
                Some(last) if joins_previous && !ideograph => {
                    last.text.push(glyph.ch);
                    last.rect = last.rect.union(&rect);
                }
                _ => spans.push(TextSpan {
                    text: glyph.ch.to_string(),
                    rect,
                    line,
                    space_after: false,
                }),
            }
            joins_previous = !ideograph;
        }
        spans
    }

    /// Text of the glyphs whose centres lie inside `area`.
    pub fn text_in(&self, area: &Rect) -> String {
        self.collect_text(|glyph| {
            glyph
                .rect
                .is_some_and(|rect| area.contains_centre_of(&rect))
        })
    }

    fn collect_text(&self, include: impl Fn(&Glyph) -> bool) -> String {
        let mut text = String::new();
        let mut separator = None;
        for glyph in &self.glyphs {
            if include(glyph) {
                if let Some(separator) = separator.take()
                    && !text.is_empty()
                {
                    text.push(separator);
                }
                text.push(glyph.ch);
            } else if glyph.ch == '\n' {
                separator = Some('\n');
            } else {
                separator = separator.or(Some(' '));
            }
        }
        text
    }

    /// Case-insensitive search that sees through line wraps and end-of-line hyphenation.
    pub fn search(&self, page_index: u32, query: &str, limit: usize) -> Vec<SearchMatch> {
        let needle: Vec<char> = fold(query.chars().map(|ch| (ch, 0, false)))
            .into_iter()
            .map(|(ch, _)| ch)
            .collect();
        if needle.is_empty() {
            return Vec::new();
        }
        let haystack = fold(
            self.glyphs
                .iter()
                .enumerate()
                .map(|(index, glyph)| (glyph.ch, index, glyph.hyphenates)),
        );

        let mut matches = Vec::new();
        let mut start = 0;
        while start + needle.len() <= haystack.len() && matches.len() < limit {
            let window = &haystack[start..start + needle.len()];
            if window.iter().map(|(ch, _)| ch).eq(needle.iter()) {
                let (first, last) = (window[0].1, window[window.len() - 1].1);
                matches.push(SearchMatch {
                    page_index,
                    text: self.flat_text(first, last + 1),
                    excerpt: self.excerpt(first, last),
                    rects: self.line_rects(first, last),
                });
                start += needle.len();
            } else {
                start += 1;
            }
        }
        matches
    }

    fn line_rects(&self, first: usize, last: usize) -> Vec<Rect> {
        let mut rects: Vec<Rect> = Vec::new();
        let mut new_line = true;
        for glyph in &self.glyphs[first..=last] {
            match (glyph.rect, rects.last_mut()) {
                (Some(rect), Some(current)) if !new_line => *current = current.union(&rect),
                (Some(rect), _) => {
                    rects.push(rect);
                    new_line = false;
                }
                (None, _) => new_line |= glyph.ch == '\n',
            }
        }
        rects
    }

    fn excerpt(&self, first: usize, last: usize) -> String {
        let start = first.saturating_sub(EXCERPT_CONTEXT_CHARS);
        let end = (last + 1 + EXCERPT_CONTEXT_CHARS).min(self.glyphs.len());
        let prefix = if start > 0 { "…" } else { "" };
        let suffix = if end < self.glyphs.len() { "…" } else { "" };
        format!("{prefix}{}{suffix}", self.flat_text(start, end).trim())
    }

    fn flat_text(&self, start: usize, end: usize) -> String {
        self.glyphs[start..end]
            .iter()
            .map(|glyph| if glyph.ch == '\n' { ' ' } else { glyph.ch })
            .collect()
    }
}

/// Lowercases and collapses whitespace, keeping each output character's source index.
/// Wrapped ideographs and hyphenated words are rejoined.
fn fold(chars: impl Iterator<Item = (char, usize, bool)>) -> Vec<(char, usize)> {
    let mut folded: Vec<(char, usize)> = Vec::new();
    let mut gap: Option<(usize, bool)> = None;
    let mut hyphen: Option<usize> = None;
    for (ch, index, hyphenates) in chars {
        if hyphenates {
            hyphen = Some(index);
            continue;
        }
        if ch.is_whitespace() {
            let wraps = ch == '\n' || gap.is_some_and(|(_, wraps)| wraps);
            gap = Some((index, wraps));
            continue;
        }
        if let Some((gap_index, wraps)) = gap.take() {
            let previous = folded.last().map(|(ch, _)| *ch);
            let rejoins = hyphen.is_some()
                || (wraps && is_ideograph(ch) && previous.is_some_and(is_ideograph));
            if previous.is_some() && !rejoins {
                folded.push((' ', gap_index));
            }
        } else if let Some(hyphen_index) = hyphen {
            folded.push(('-', hyphen_index));
        }
        hyphen = None;
        folded.extend(ch.to_lowercase().map(|ch| (ch, index)));
    }
    folded
}

fn is_ideograph(ch: char) -> bool {
    matches!(ch,
        '\u{3000}'..='\u{30FF}'
        | '\u{3400}'..='\u{4DBF}'
        | '\u{4E00}'..='\u{9FFF}'
        | '\u{F900}'..='\u{FAFF}'
        | '\u{FF00}'..='\u{FFEF}'
        | '\u{20000}'..='\u{3FFFF}')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(text: &str) -> PageText {
        let mut page = PageText::default();
        let (mut column, mut row) = (0.0, 0.0);
        for ch in text.chars() {
            let rect = Rect {
                x: column * 10.0,
                y: row * 20.0,
                width: 10.0,
                height: 12.0,
            };
            page.push(ch, rect);
            column += 1.0;
            if ch == '\n' {
                (column, row) = (0.0, row + 1.0);
            }
        }
        page
    }

    #[test]
    fn splits_words_and_ideographs_into_spans() {
        let spans = page("Hello PDF\r\n中文 ok").spans();
        let summary: Vec<_> = spans
            .iter()
            .map(|span| (span.text.as_str(), span.line, span.space_after))
            .collect();
        assert_eq!(
            summary,
            [
                ("Hello", 0, true),
                ("PDF", 0, false),
                ("中", 1, false),
                ("文", 1, true),
                ("ok", 1, false),
            ]
        );
        assert_eq!(spans[0].rect.width, 50.0);
    }

    #[test]
    fn search_crosses_line_wraps_with_one_rect_per_line() {
        let matches = page("A bounding\r\nBox here").search(3, "bounding  box", 10);
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].page_index, 3);
        assert_eq!(matches[0].text, "bounding Box");
        assert_eq!(matches[0].rects.len(), 2);
        assert_eq!(matches[0].rects[0].width, 80.0);
        assert_eq!(matches[0].rects[1].width, 30.0);
    }

    #[test]
    fn search_rejoins_hyphenated_words_and_wrapped_ideographs() {
        assert_eq!(
            page("inter\u{2}\r\nnational")
                .search(0, "International", 10)
                .len(),
            1
        );
        assert_eq!(page("注意力\r\n机制").search(0, "注意力机制", 10).len(), 1);
        assert!(page("abc").search(0, "   ", 10).is_empty());
        assert_eq!(page("a a a a").search(0, "a", 2).len(), 2);
    }

    #[test]
    fn extracts_text_inside_an_area() {
        let area = Rect {
            x: 60.0,
            y: 0.0,
            width: 40.0,
            height: 40.0,
        };
        assert_eq!(page("hello world\nsecond line").text_in(&area), "worl\nlin");
    }
}
