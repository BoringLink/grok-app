use serde_json::Value;
use std::io::{self, Read, Write};

pub(super) const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_HEADER_LINE_BYTES: usize = 8 * 1024;

pub(super) fn write_message(writer: &mut impl Write, message: &Value) -> io::Result<()> {
    let body = serde_json::to_vec(message)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "message is not valid JSON"))?;
    if body.len() > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "message exceeds the maximum size",
        ));
    }
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(&body)?;
    writer.flush()
}

pub(super) fn read_message(reader: &mut impl Read) -> io::Result<Option<Value>> {
    let mut content_length = None;
    let mut received_line = false;
    let mut header_bytes = 0usize;
    loop {
        let Some(line) = read_header_line(reader)? else {
            return if received_line {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "incomplete message header",
                ))
            } else {
                Ok(None)
            };
        };
        received_line = true;
        header_bytes = header_bytes.saturating_add(line.len() + 2);
        if header_bytes > MAX_HEADER_LINE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "message headers exceed the maximum size",
            ));
        }
        if line.is_empty() {
            break;
        }
        let line = std::str::from_utf8(&line)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid message header"))?;
        if let Some((header, value)) = line.split_once(':') {
            if header.trim().eq_ignore_ascii_case("Content-Length") {
                if content_length.is_some() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "duplicate Content-Length header",
                    ));
                }
                let length = value.trim().parse::<usize>().map_err(|_| {
                    io::Error::new(io::ErrorKind::InvalidData, "invalid Content-Length")
                })?;
                if length > MAX_MESSAGE_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "message exceeds the maximum size",
                    ));
                }
                content_length = Some(length);
            }
        } else {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid message header",
            ));
        }
    }
    let length = content_length
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing Content-Length"))?;
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid JSON message"))
}

fn read_header_line(reader: &mut impl Read) -> io::Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    loop {
        let mut byte = [0];
        match reader.read(&mut byte) {
            Ok(0) if line.is_empty() => return Ok(None),
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "incomplete message header",
                ));
            }
            Ok(_) => {
                if byte[0] == b'\n' {
                    if line.last() == Some(&b'\r') {
                        line.pop();
                    }
                    return Ok(Some(line));
                }
                if line.len() == MAX_HEADER_LINE_BYTES {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "message header exceeds the maximum size",
                    ));
                }
                line.push(byte[0]);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct SplitReader {
        inner: Cursor<Vec<u8>>,
        max_chunk: usize,
    }

    impl Read for SplitReader {
        fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
            let len = output.len().min(self.max_chunk);
            self.inner.read(&mut output[..len])
        }
    }

    #[test]
    fn content_length_round_trip_and_split_reads() {
        let message = serde_json::json!({"jsonrpc":"2.0","method":"initialize","id":7});
        let mut encoded = Vec::new();
        write_message(&mut encoded, &message).expect("encode");
        assert!(encoded.starts_with(b"Content-Length: "));
        let mut reader = SplitReader {
            inner: Cursor::new(encoded),
            max_chunk: 1,
        };
        assert_eq!(read_message(&mut reader).expect("decode"), Some(message));
        assert_eq!(read_message(&mut reader).expect("eof"), None);
    }

    #[test]
    fn rejects_oversized_messages_on_read_and_write() {
        let frame = format!("Content-Length: {}\r\n\r\n", MAX_MESSAGE_BYTES + 1);
        let mut reader = Cursor::new(frame.into_bytes());
        let error = read_message(&mut reader).expect_err("oversized input");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        let oversized = Value::String("x".repeat(MAX_MESSAGE_BYTES));
        let error = write_message(&mut Vec::new(), &oversized).expect_err("oversized output");
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn malformed_frames_return_invalid_data() {
        for frame in [
            b"Content-Length: nope\r\n\r\n".as_slice(),
            b"X-Header: value\r\n\r\n",
            b"Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
            b"Content-Length: 1\r\n\r\nx",
        ] {
            let error = read_message(&mut Cursor::new(frame)).expect_err("invalid frame");
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
        }
    }
}
