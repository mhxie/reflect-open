//! The timed text of a transcript.

use serde::{Deserialize, Serialize};

/// One transcribed stretch of the recording, in milliseconds from its start.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSegment {
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

/// The transcript of `segments`. A segment can arrive with or without a space
/// at its edge, so a space goes in wherever neither side brings one and the
/// two sides aren't both CJK.
pub fn join_segments(segments: &[TranscriptSegment]) -> String {
    let mut text = String::new();
    for segment in segments {
        let next = segment.text.as_str();
        if let (Some(last), Some(first)) = (text.chars().last(), next.chars().next())
            && !last.is_whitespace()
            && !first.is_whitespace()
            && !(is_cjk(last) && is_cjk(first))
        {
            text.push(' ');
        }
        text.push_str(next);
    }
    text.trim().to_string()
}

/// Han, kana, Hangul, and their punctuation and fullwidth forms: scripts
/// written without spaces between words.
fn is_cjk(c: char) -> bool {
    matches!(c,
        '\u{1100}'..='\u{11ff}'
            | '\u{2e80}'..='\u{9fff}'
            | '\u{ac00}'..='\u{d7af}'
            | '\u{f900}'..='\u{faff}'
            | '\u{ff00}'..='\u{ffef}'
            | '\u{20000}'..='\u{2ffff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segment(text: &str) -> TranscriptSegment {
        TranscriptSegment {
            start_ms: 0,
            end_ms: 0,
            text: text.to_string(),
        }
    }

    #[test]
    fn joins_english_and_chinese_segments_without_extra_spacing() {
        let segments = [
            segment(" Let's ship it."),
            segment(" 我们下周"),
            segment("发预算表。"),
        ];
        assert_eq!(
            join_segments(&segments),
            "Let's ship it. 我们下周发预算表。"
        );
        assert_eq!(join_segments(&[]), "");
    }

    #[test]
    fn spaces_a_language_switch_that_arrives_without_one() {
        let segments = [
            segment("测试一下"),
            segment("How do you do?"),
            segment("Fine."),
            segment("好的。"),
        ];
        assert_eq!(
            join_segments(&segments),
            "测试一下 How do you do? Fine. 好的。"
        );
    }
}
