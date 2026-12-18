//! AC4: Host catalog + scan support aligned with the Settings channel list.

#[cfg(test)]
mod tests {
    use crate::remote_im::channels::{self, CATALOG_CHANNELS};
    use crate::remote_im::feishu_reg;

    /// Mirrors frontend `REQUIRED_CHANNEL_IDS` and `scanSupport: true` in `channelSchemaCatalog.ts`.
    const GUI_CHANNELS: &[&str] = &["feishu", "lark"];

    #[test]
    fn catalog_matches_settings_channel_list() {
        assert_eq!(CATALOG_CHANNELS, GUI_CHANNELS);
    }

    #[test]
    fn scan_support_gui_matches_host() {
        for ch in GUI_CHANNELS {
            assert!(
                feishu_reg::channel_supports_scan(ch),
                "Host rejects scan for {ch}"
            );
        }
        for removed in ["weixin", "telegram", "dingtalk"] {
            assert!(!feishu_reg::channel_supports_scan(removed));
            assert!(!channels::is_supported_channel(removed));
        }
    }

    #[test]
    fn feishu_protocol_is_long_connection() {
        let p = channels::protocol_for("feishu");
        assert!(p.contains("ws") || p.contains("long"), "protocol={p}");
    }
}
