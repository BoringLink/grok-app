//! Tracker sources: where a task comes from and how its status reads in that
//! tracker's vocabulary. Only the local source exists; an external tracker
//! (Feishu / Lark requirements) adds a source plus its own status mapping.
// Nothing reads a status type until a second source exists.
#![cfg_attr(not(test), allow(dead_code))]

use super::types::{TaskSource, TaskStatus};

/// Tracker-neutral status category, the shape external trackers group by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StatusType {
    Backlog,
    Unstarted,
    Started,
    Completed,
    Canceled,
}

pub fn status_type(status: TaskStatus) -> StatusType {
    match status {
        TaskStatus::Backlog => StatusType::Backlog,
        TaskStatus::Todo => StatusType::Unstarted,
        TaskStatus::InProgress | TaskStatus::InReview => StatusType::Started,
        TaskStatus::Done => StatusType::Completed,
        TaskStatus::Canceled => StatusType::Canceled,
    }
}

pub trait TrackerSource {
    fn source(&self) -> TaskSource;

    fn status_type(&self, status: TaskStatus) -> StatusType {
        status_type(status)
    }
}

pub struct LocalSource;

impl TrackerSource for LocalSource {
    fn source(&self) -> TaskSource {
        TaskSource::Local
    }
}
