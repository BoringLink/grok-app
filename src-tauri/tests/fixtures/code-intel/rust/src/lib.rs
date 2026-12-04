pub mod api;
pub mod nested;
mod missing_module;
use crate::api::greet as imported_greet;
pub use crate::api::{Runner, Service};
use crate::missing::Missing;

macro_rules! local_macro {
    () => {};
}
macro_rules! declare_generated_module {
    () => { mod generated; };
}
declare_generated_module!();

pub fn call() {
    imported_greet();
}
