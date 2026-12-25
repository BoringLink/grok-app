//! Native image attachment delivery and image-ref helpers.
//!
//! Uploaded images go straight to the main model as ACP `image` blocks; Grok
//! Build serializes them natively for `chat_completions` (`image_url`),
//! `responses` (`input_image`), and `messages` (base64 `image`). The Host never
//! strips user images for a side-channel description pass. This module never
//! mutates `[models].default`, never activates provider routes, never rewrites
//! auth.json.

use std::collections::HashSet;

use base64::Engine;
use serde_json::{json, Value};

use crate::store::MessageAttachmentStored;

/// Official Grok catalog base (from CLI `models_cache.json` / grok-4.5 info).
pub const OFFICIAL_GROK_BASE_URL: &str = "https://cli-chat-proxy.grok.com/v1";
/// Official catalog uses the Responses API.
pub const OFFICIAL_GROK_API_BACKEND: &str = "responses";

/// Image extensions Grok Build accepts as native multimodal blocks.
const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic", "avif",
];

/// Cap a single base64 image block so one oversized file cannot blow up ACP stdin.
const MAX_IMAGE_BLOCK_BYTES: u64 = 40 * 1024 * 1024;

/// Pure MIME lookup from extension (default `image/png` only for png/unknown).
pub fn image_mime_for_path(path: &str) -> &'static str {
    match path_ext(path).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "heic" => "image/heic",
        "avif" => "image/avif",
        _ => "image/png",
    }
}

fn path_ext(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}

fn path_is_image(path: &str) -> bool {
    let ext = path_ext(path);
    IMAGE_EXTS.iter().any(|e| *e == ext)
}

/// Formats Grok Build serializes as native upstream image blocks (`image_url` /
/// `input_image` / base64 `image`). Other extensions stay as `@path` text.
const NATIVE_IMAGE_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];

pub fn supports_native_image_block(path: &str) -> bool {
    let ext = path_ext(path);
    NATIVE_IMAGE_EXTS.iter().any(|e| *e == ext)
}

fn is_remote_ref(path: &str) -> bool {
    let p = path.trim();
    p.starts_with("http://") || p.starts_with("https://")
}

fn is_abs_local_path(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with('/')
        || (b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b[2] == b'\\' || b[2] == b'/'))
}

fn canonical_dedup_key(path: &str) -> String {
    let p = path.trim();
    let b = p.as_bytes();
    if b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        p.replace('\\', "/")
    } else {
        p.to_string()
    }
}

fn parse_at_abs_path(trimmed: &str) -> Option<&str> {
    let path = trimmed.strip_prefix('@')?;
    if is_abs_local_path(path) {
        Some(path)
    } else {
        None
    }
}

/// Remove mid-line `@/abs/img.png` (or Windows) tokens; collect paths.
/// Walks by `char` so UTF-8 captions are never corrupted.
/// Boundary characters that close a path token without belonging to it.
fn is_token_trailing_char(ch: char) -> bool {
    ch.is_whitespace()
        || ch == '@'
        || matches!(
            ch,
            '`' | '"' | '\'' | ')' | '(' | ']' | '[' | '，' | '。' | '）' | '、'
        )
}

/// Walk one line for image `@abs` refs. `in_code` tracks inline backtick spans;
/// when true inside a code span, refs are left untouched.
fn scan_inline_image_line<F>(line: &str, in_code: &mut bool, mut on_token: F) -> String
where
    F: FnMut(&str) -> bool,
{
    let mut out = String::with_capacity(line.len());
    let mut chars = line.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c == '`' {
            *in_code = !*in_code;
            out.push(c);
            continue;
        }
        if c == '@' && !*in_code {
            let rest = &line[i + c.len_utf8()..];
            if is_abs_local_path(rest) {
                let raw_end = rest.find(is_token_trailing_char).unwrap_or(rest.len());
                // Trim sentence punctuation (`.`, `,`, `:`) while keeping real file extensions intact.
                let trimmed = rest[..raw_end].trim_end_matches(['.', ',', ';', ':']);
                let consumed = trimmed.len();
                if path_is_image(trimmed) && on_token(trimmed) {
                    let skip_to = i + c.len_utf8() + consumed;
                    while chars.peek().map(|(j, _)| *j < skip_to).unwrap_or(false) {
                        chars.next();
                    }
                    continue;
                }
            }
        }
        out.push(c);
    }
    out
}

fn strip_inline_image_at_refs(line: &str) -> (String, Vec<String>) {
    let mut in_code = false;
    let mut found = Vec::new();
    let out = scan_inline_image_line(line, &mut in_code, |p| {
        found.push(p.to_string());
        true
    });
    let mut cleaned = out;
    while cleaned.contains("  ") {
        cleaned = cleaned.replace("  ", " ");
    }
    (cleaned, found)
}

fn is_fence_line(trimmed: &str) -> bool {
    trimmed.starts_with("```") || trimmed.starts_with("~~~")
}

/// Strip image `@path` refs (sole-line and mid-line). Returns `(cleaned_text, paths)`.
/// Still used by X-intent detection to ignore filesystem paths.
pub fn strip_image_at_paths(prompt: &str) -> (String, Vec<String>) {
    let mut stripped: Vec<String> = Vec::new();
    let mut out_lines: Vec<String> = Vec::new();

    let mut in_fence = false;
    for line in prompt.lines() {
        let trimmed = line.trim();
        if is_fence_line(trimmed) {
            in_fence = !in_fence;
            out_lines.push(line.to_string());
            continue;
        }
        if !in_fence {
            if let Some(path) = parse_at_abs_path(trimmed) {
                if path_is_image(path) {
                    if !stripped.iter().any(|p| p == path) {
                        stripped.push(path.to_string());
                    }
                    continue;
                }
            }
        }
        if !in_fence {
            let (rest, found) = strip_inline_image_at_refs(line);
            for p in found {
                if !stripped.iter().any(|x| x == &p) {
                    stripped.push(p);
                }
            }
            let rest = rest.trim_end().to_string();
            out_lines.push(rest);
        } else {
            out_lines.push(line.to_string());
        }
    }
    while out_lines
        .last()
        .map(|l| l.trim().is_empty())
        .unwrap_or(false)
    {
        out_lines.pop();
    }
    (out_lines.join("\n"), stripped)
}

fn attachment_kind_is_image(att: &MessageAttachmentStored) -> bool {
    if att.is_dir {
        return false;
    }
    if let Some(kind) = att.kind.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
        if kind.eq_ignore_ascii_case("image") {
            return true;
        }
        if matches!(
            kind.to_ascii_lowercase().as_str(),
            "file" | "video" | "audio"
        ) {
            return false;
        }
    }
    supports_native_image_block(&att.name) || supports_native_image_block(&att.path)
}

fn resolve_attachment_fs_path(
    att: &MessageAttachmentStored,
    materialize: &dyn Fn(&str) -> Result<std::path::PathBuf, String>,
) -> Option<String> {
    if let Some(id) = att.id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
        match materialize(id) {
            Ok(p) => {
                let s = p.to_string_lossy().into_owned();
                return if supports_native_image_block(&s) || supports_native_image_block(&att.name)
                {
                    Some(s)
                } else {
                    None
                };
            }
            Err(err) => {
                tracing::warn!(
                    target: "models_aux",
                    attachment_id = %id,
                    "attachment store materialize failed, falling back to path: {err}"
                );
            }
        }
    }
    let p = att.path.trim();
    if p.is_empty() || is_remote_ref(p) || !is_abs_local_path(p) || !supports_native_image_block(p)
    {
        return None;
    }
    Some(p.to_string())
}

fn read_image_base64(path: &str) -> Result<(String, &'static str), String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("stat failed: {e}"))?;
    if !meta.is_file() {
        return Err("not a regular file".into());
    }
    if meta.len() > MAX_IMAGE_BLOCK_BYTES {
        return Err(format!("image too large ({} bytes)", meta.len()));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("read failed: {e}"))?;
    Ok((
        base64::engine::general_purpose::STANDARD.encode(&bytes),
        image_mime_for_path(path),
    ))
}

/// Compose `[text?, ...images]` blocks; keeps the text block first so slash
/// commands at byte 0 are recognized by Grok Build.
pub fn build_prompt_blocks(text: &str, image_blocks: Vec<Value>) -> Vec<Value> {
    let mut blocks = Vec::with_capacity(1 + image_blocks.len());
    if !text.is_empty() || image_blocks.is_empty() {
        blocks.push(json!({ "type": "text", "text": text }));
    }
    blocks.extend(image_blocks);
    blocks
}

#[derive(Debug, Default)]
pub struct NativeImagePrompt {
    /// Clean user-facing text block (keeps non-image `@path` and goal command).
    pub text: String,
    /// ACP `{ "type": "image", "data", "mimeType" }` blocks in user order.
    pub image_blocks: Vec<Value>,
    /// Local paths that were converted to native image blocks (delivery order).
    pub delivered_paths: Vec<String>,
}

impl NativeImagePrompt {
    pub fn has_images(&self) -> bool {
        !self.image_blocks.is_empty()
    }
}

/// Extract native ACP image blocks for this turn.
///
/// Sources (deduplicated, preserving user order):
/// 1. image attachments (resolved via AttachmentStore id or filesystem `path`);
/// 2. inline `@/abs/image` tokens in the prompt.
///
/// Only the delivered image tokens are removed from `text`. Unreadable or
/// missing image files keep their `@path` text as graceful fallback and log a
/// warning. Non-image attachments stay as `@path` text untouched.
pub fn build_native_image_prompt(
    prompt: &str,
    attachments: Option<&[MessageAttachmentStored]>,
) -> NativeImagePrompt {
    build_native_image_prompt_with(prompt, attachments, &|id| {
        crate::attachments::shared().and_then(|store| store.materialize(id))
    })
}

fn build_native_image_prompt_with(
    prompt: &str,
    attachments: Option<&[MessageAttachmentStored]>,
    materialize: &dyn Fn(&str) -> Result<std::path::PathBuf, String>,
) -> NativeImagePrompt {
    let mut candidates: Vec<String> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();

    let mut push_candidate = |path: String| {
        let key = canonical_dedup_key(&path);
        if seen_keys.insert(key) {
            candidates.push(path);
        }
    };

    if let Some(atts) = attachments {
        for att in atts {
            if !attachment_kind_is_image(att) {
                continue;
            }
            if let Some(fs_path) = resolve_attachment_fs_path(att, materialize) {
                push_candidate(fs_path);
            }
        }
    }

    // Prompt text must keep attachment `@path` tokens for non-images, while
    // inline/sole-line image `@path` tokens are scanned in appearance order.
    for p in extract_native_inline_image_paths(prompt) {
        push_candidate(p);
    }

    if candidates.is_empty() {
        return NativeImagePrompt {
            text: prompt.to_string(),
            ..Default::default()
        };
    }

    let mut out = NativeImagePrompt {
        text: prompt.to_string(),
        ..Default::default()
    };
    let mut delivered_set: HashSet<String> = HashSet::new();
    let mut seen_payloads: HashSet<String> = HashSet::new();
    for path in candidates {
        match read_image_base64(&path) {
            Ok((b64, mime)) => {
                if !seen_payloads.insert(b64.clone()) {
                    // Same pixels already attached from another path — strip this
                    // token too because its image is already in image_blocks.
                    delivered_set.insert(canonical_dedup_key(&path));
                    continue;
                }
                let key = canonical_dedup_key(&path);
                delivered_set.insert(key);
                out.image_blocks.push(json!({
                    "type": "image",
                    "data": b64,
                    "mimeType": mime,
                }));
                out.delivered_paths.push(path);
            }
            Err(err) => {
                tracing::warn!(
                    target: "models_aux",
                    path = %path,
                    "native image read failed; keeping @path text fallback: {err}"
                );
            }
        }
    }

    if delivered_set.is_empty() {
        return out;
    }

    out.text = strip_delivered_native_refs(prompt, &delivered_set);
    out
}

pub(crate) fn extract_native_inline_image_paths(prompt: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_fence = false;
    for line in prompt.replace("\r\n", "\n").replace('\r', "\n").lines() {
        let trimmed = line.trim();
        if is_fence_line(trimmed) {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        if let Some(path) = parse_at_abs_path(trimmed) {
            if supports_native_image_block(path) && !out.iter().any(|p| p == path) {
                out.push(path.to_string());
            }
        }
        let mut in_code = false;
        scan_inline_image_line(line, &mut in_code, |p| {
            if supports_native_image_block(p) && !out.iter().any(|x| x == p) {
                out.push(p.to_string());
            }
            false
        });
    }
    out
}

/// Strip ONLY native-supported image `@path` tokens that were delivered
/// (used by both prompt building and continuity text comparison).
pub fn strip_delivered_native_refs(prompt: &str, delivered_keys: &HashSet<String>) -> String {
    strip_native_refs_matching(prompt, &|p| {
        delivered_keys.contains(&canonical_dedup_key(p))
    })
}

/// Remove all native-image `@path` tokens for symmetric text comparison.
pub fn strip_all_native_image_refs(prompt: &str) -> String {
    strip_native_refs_matching(prompt, &|p| supports_native_image_block(p))
}

fn strip_native_refs_matching(prompt: &str, should_strip: &dyn Fn(&str) -> bool) -> String {
    let normalized = prompt.replace("\r\n", "\n").replace('\r', "\n");
    let mut kept: Vec<String> = Vec::new();
    let mut in_fence = false;
    for line in normalized.split('\n') {
        let trimmed = line.trim();
        if is_fence_line(trimmed) {
            in_fence = !in_fence;
            kept.push(line.to_string());
            continue;
        }
        if in_fence {
            kept.push(line.to_string());
            continue;
        }
        if let Some(path) = parse_at_abs_path(trimmed) {
            if supports_native_image_block(path) && should_strip(path) {
                continue;
            }
            kept.push(line.to_string());
            continue;
        }
        let mut in_code = false;
        let mut cleaned = scan_inline_image_line(line, &mut in_code, |candidate| {
            supports_native_image_block(candidate) && should_strip(candidate)
        });
        while cleaned.contains("  ") {
            cleaned = cleaned.replace("  ", " ");
        }
        kept.push(cleaned);
    }
    // Collapse 3+ newlines left by removed sole-line tokens down to one blank line.
    let joined = kept.join("\n");
    let mut collapsed = String::with_capacity(joined.len());
    let mut newline_run = 0usize;
    for ch in joined.chars() {
        if ch == '\n' {
            newline_run += 1;
            if newline_run <= 2 {
                collapsed.push(ch);
            }
        } else {
            newline_run = 0;
            collapsed.push(ch);
        }
    }
    let t = collapsed.trim();
    if t.is_empty() {
        String::new()
    } else {
        t.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn att(path: &str) -> MessageAttachmentStored {
        MessageAttachmentStored {
            path: path.to_string(),
            name: path.rsplit('/').next().unwrap_or(path).to_string(),
            is_dir: false,
            ..Default::default()
        }
    }

    struct TempDirGuard(std::path::PathBuf);

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_png(name: &str, bytes: &[u8]) -> (TempDirGuard, String) {
        let dir = std::env::temp_dir().join(format!("t11-native-img-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let file = dir.join(name);
        std::fs::write(&file, bytes).expect("write fixture");
        let p = file.to_string_lossy().into_owned();
        (TempDirGuard(dir), p)
    }

    #[test]
    fn mime_mapping_supports_common_image_formats() {
        assert_eq!(image_mime_for_path("/a/x.png"), "image/png");
        assert_eq!(image_mime_for_path("/a/x.jpg"), "image/jpeg");
        assert_eq!(image_mime_for_path("/a/x.JPEG"), "image/jpeg");
        assert_eq!(image_mime_for_path("/a/x.webp"), "image/webp");
        assert_eq!(image_mime_for_path("/a/x.gif"), "image/gif");
        assert_eq!(image_mime_for_path("/a/x.bmp"), "image/bmp");
    }

    #[test]
    fn multiple_images_dedup_and_preserve_user_order() {
        let (_d1, p1) = temp_png("one.png", b"png-one");
        let (_d2, p2) = temp_png("two.jpg", b"jpg-two");
        let prompt = format!("compare these\n\n@{p1}\n@{p2}");
        let out = build_native_image_prompt(&prompt, None);
        assert_eq!(out.text, "compare these");
        assert_eq!(out.image_blocks.len(), 2);
        assert_eq!(out.delivered_paths, vec![p1.clone(), p2.clone()]);
        assert_eq!(out.image_blocks[0]["mimeType"], "image/png");
        assert_eq!(out.image_blocks[1]["mimeType"], "image/jpeg");
        assert_eq!(
            out.image_blocks[0]["data"].as_str().unwrap(),
            base64::engine::general_purpose::STANDARD.encode(b"png-one")
        );
        let blocks = build_prompt_blocks(&out.text, out.image_blocks);
        assert_eq!(blocks[0]["type"], "text");
        assert_eq!(blocks.len(), 3);

        // Same image via attachment + @ref only appears once.
        let again = build_native_image_prompt(&prompt, Some(&[att(&p1)]));
        assert_eq!(again.image_blocks.len(), 2);
    }

    #[test]
    fn attachment_and_inline_mix_keeps_non_image_at_paths() {
        let (_d1, img) = temp_png("shot.webp", b"webp-bytes");
        let prompt = format!("look at @{img} and read @/tmp/notes.md");
        let out = build_native_image_prompt(&prompt, Some(&[att(&img), att("/tmp/notes.md")]));
        assert_eq!(out.image_blocks.len(), 1);
        assert_eq!(out.image_blocks[0]["mimeType"], "image/webp");
        assert!(out.text.starts_with("look at"), "{}", out.text);
        assert!(out.text.ends_with("read @/tmp/notes.md"), "{}", out.text);
    }

    #[test]
    fn attachment_with_only_id_materializes_from_store_or_falls_back() {
        // A missing id and missing path leaves nothing attachable — text untouched.
        let _home = crate::test_support::TestAppHome::new("att-id-fallback");
        let a = MessageAttachmentStored {
            id: Some("019b0000-0000-7000-8000-000000000000".into()),
            path: String::new(),
            kind: Some("image".into()),
            ..Default::default()
        };
        let out = build_native_image_prompt("hello", Some(&[a]));
        assert!(!out.has_images());
        assert_eq!(out.text, "hello");
    }

    #[test]
    fn missing_or_unreadable_image_keeps_at_path_fallback() {
        let missing = "/tmp/definitely-missing-t11-image-xyz.png";
        let prompt = format!("see\n\n@{missing}");
        let out = build_native_image_prompt(&prompt, None);
        assert!(!out.has_images());
        assert_eq!(out.text, prompt);
        assert_eq!(build_prompt_blocks(&out.text, out.image_blocks).len(), 1);

        // One good + one missing: good becomes block, missing stays as @path.
        let (_d, good) = temp_png("ok.png", b"good");
        let mixed = format!("@{missing}\n@{good}\ncaption");
        let mixed_out = build_native_image_prompt(&mixed, None);
        assert_eq!(mixed_out.image_blocks.len(), 1);
        assert!(mixed_out.text.contains(&format!("@{missing}")));
        assert!(!mixed_out.text.contains(&format!("@{good}")));
        assert!(mixed_out.text.contains("caption"));
    }

    #[test]
    fn image_only_prompt_emits_single_image_block_without_empty_text() {
        let (_d, p) = temp_png("only.png", b"only");
        let out = build_native_image_prompt(&format!("@{p}"), None);
        assert_eq!(out.text, "");
        let blocks = build_prompt_blocks(&out.text, out.image_blocks);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0]["type"], "image");
    }

    #[test]
    fn goal_prefix_stays_at_byte_zero_of_first_text_block() {
        let (_d, p) = temp_png("goal.png", b"goal-png");
        let out = build_native_image_prompt(&format!("/goal\ninspect @{p}"), None);
        assert_eq!(out.text, "/goal\ninspect");
        let blocks = build_prompt_blocks(&out.text, out.image_blocks);
        assert!(blocks[0]["text"].as_str().unwrap().starts_with("/goal\n"));
    }

    #[test]
    fn strip_preserves_chinese_utf8() {
        let (clean, found) = strip_image_at_paths("看图 @/Users/me/Desktop/图片.png 中文");
        assert_eq!(found, vec!["/Users/me/Desktop/图片.png"]);
        assert_eq!(clean, "看图 中文");
    }

    #[test]
    fn strip_image_at_paths_removes_sole_and_inline() {
        let (clean, paths) =
            strip_image_at_paths("before\n@/tmp/a.png\nmid @/tmp/b.jpg end\nafter");
        assert_eq!(paths, vec!["/tmp/a.png", "/tmp/b.jpg"]);
        assert_eq!(clean, "before\nmid end\nafter");
    }

    #[test]
    fn id_only_store_attachment_resolves_via_materialize_and_dedups_with_at_ref() {
        let (_d, p1) = temp_png("store-copy.png", b"store-pixels");
        let p1_for_lookup = p1.clone();
        let att = MessageAttachmentStored {
            id: Some("019b0000-0000-7000-8000-000000000001".into()),
            path: String::new(),
            name: "store-copy.png".into(),
            kind: Some("image".into()),
            ..Default::default()
        };
        // Only text in prompt, store resolves path.
        let out =
            build_native_image_prompt_with("see card", Some(std::slice::from_ref(&att)), &|id| {
                assert_eq!(id, "019b0000-0000-7000-8000-000000000001");
                Ok(std::path::PathBuf::from(&p1_for_lookup))
            });
        assert_eq!(out.image_blocks.len(), 1);
        assert_eq!(out.text, "see card");
        assert_eq!(out.delivered_paths, vec![p1.clone()]);

        // Attachment card + trailing @path for same file → single image block, clean text.
        let prompt = format!("see card\n\n@{p1}");
        let both = build_native_image_prompt_with(&prompt, Some(&[att]), &|_| {
            Ok(std::path::PathBuf::from(&p1_for_lookup))
        });
        assert_eq!(both.image_blocks.len(), 1);
        assert_eq!(both.text, "see card");
    }

    #[test]
    fn identical_image_bytes_at_different_paths_are_delivered_once() {
        let (_d1, p1) = temp_png("a.png", b"same-bytes");
        let (_d2, p2) = temp_png("b.png", b"same-bytes");
        let prompt = format!("both\n@{p1}\n@{p2}");
        let out = build_native_image_prompt(&prompt, None);
        assert_eq!(out.image_blocks.len(), 1);
        assert_eq!(out.text, "both");
    }

    #[test]
    fn missing_store_materialize_falls_back_to_attachment_path() {
        let (_d, p1) = temp_png("fallback.jpg", b"jpeg-fallback");
        let att = MessageAttachmentStored {
            id: Some("019b0000-0000-7000-8000-000000000002".into()),
            path: p1.clone(),
            name: "fallback.jpg".into(),
            kind: Some("image".into()),
            ..Default::default()
        };
        let out = build_native_image_prompt_with("fallback", Some(&[att]), &|_| {
            Err("missing blob".into())
        });
        assert_eq!(out.image_blocks.len(), 1);
        assert_eq!(out.image_blocks[0]["mimeType"], "image/jpeg");
        assert_eq!(out.text, "fallback");
    }

    #[test]
    fn directory_attachments_are_never_delivered_as_images() {
        let (_d, p1) = temp_png("dir.png", b"dir-bytes");
        let dir = std::path::Path::new(&p1).parent().unwrap();
        let mut a = att(&dir.to_string_lossy());
        a.name = "dir.png".into();
        a.is_dir = true;
        let out = build_native_image_prompt("list this", Some(&[a]));
        assert!(!out.has_images());
        assert_eq!(out.text, "list this");
    }

    #[test]
    fn attachment_kind_non_image_is_not_delivered() {
        let (_d, p) = temp_png("weird.png", b"bytes");
        let mut a = att(&p);
        a.kind = Some("file".into());
        let out = build_native_image_prompt("check", Some(&[a]));
        assert!(!out.has_images());
    }

    #[test]
    fn code_spans_and_fences_are_not_stripped_or_attached_as_images() {
        let (_d, p) = temp_png("code.png", b"code-png");
        let prompt = format!("look `@{p}` inline\n\n```\n@{p}\n```\n\nplease see @{p}\n");
        let out = build_native_image_prompt(&prompt, None);
        assert_eq!(
            out.image_blocks.len(),
            1,
            "only the non-code @ref is delivered"
        );
        assert_eq!(
            out.text.matches(&format!("@{p}")).count(),
            2,
            "code-span and fence refs must both stay in text: {}",
            out.text
        );
        assert!(out.text.contains("please see"));
    }

    #[test]
    fn strip_all_native_image_refs_keeps_non_native_extensions_like_svg() {
        let s = strip_all_native_image_refs("see @/tmp/a.png and @/tmp/b.svg");
        assert!(!s.contains("@/tmp/a.png"), "{s}");
        assert!(s.contains("@/tmp/b.svg"), "{s}");
    }
}
