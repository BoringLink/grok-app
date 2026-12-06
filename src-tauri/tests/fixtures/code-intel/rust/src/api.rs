pub const VALUE: usize = 7;
pub static VERSION: &str = "1";
pub type Label = String;
pub(crate) fn crate_only() {}
pub fn greet() {}

pub struct Runner;
pub enum State {
    Ready,
}
pub trait Service {
    fn start(&self);
}

impl Runner {
    pub fn execute(&self) {}
}
