//! AC4: Host catalog + scan support aligned with the Settings channel list.

#[cfg(test)]
mod tests {
    use crate::remote_im::channels::{self, CATALOG_CHANNELS};
    use crate::remote_im::feishu_reg;

    /// Mirrors frontend `REQUIRED_CHANNEL_IDS` and `scanSupport: true` in `channelSchemaCatalog.ts`.
    const GUI_CHANNELS: &[&str] = &["feishu", "lark", "telegram", "qqbot"];

    #[test]
    fn catalog_matches_settings_channel_list() {
        assert_eq!(CATALOG_CHANNELS, GUI_CHANNELS);
    }

    #[test]
    fn scan_support_gui_matches_host() {
        for ch in ["feishu", "lark"] {
            assert!(
                feishu_reg::channel_supports_scan(ch),
                "Host rejects scan for {ch}"
            );
        }
        for no_scan in ["telegram", "qqbot", "weixin"] {
            assert!(
                !feishu_reg::channel_supports_scan(no_scan),
                "unexpected scan support for {no_scan}"
            );
        }
        assert!(!channels::is_supported_channel("weixin"));
        assert!(!channels::is_supported_channel("qq"));
    }

    #[test]
    fn protocol_names_match_transports() {
        let p = channels::protocol_for("feishu");
        assert!(p.contains("ws") || p.contains("long"), "protocol={p}");
        assert_eq!(channels::protocol_for("telegram"), "telegram-getupdates");
        assert_eq!(channels::protocol_for("qqbot"), "qqbot-official-gateway");
    }
}
