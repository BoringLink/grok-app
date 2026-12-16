mod worktree_path_tests {
    use super::*;

    #[test]
    fn sibling_path_next_to_main() {
        assert_eq!(
            build_worktree_sibling_path("/Users/me/repo", "feat").unwrap(),
            "/Users/me/repo-feat"
        );
    }
}
