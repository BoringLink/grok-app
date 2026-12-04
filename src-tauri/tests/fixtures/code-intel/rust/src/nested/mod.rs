use super::api::greet as parent_greet;
mod child;
use self::child::run as child_run;

pub fn call() {
    parent_greet();
    child_run();
}
