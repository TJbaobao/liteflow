// 只用来问本机客户端的 /health：回环地址上的明文 HTTP，自己拼一个请求就够了，不用再带一个网络库
use std::{
    io::{Read, Write},
    net::TcpStream,
    time::Duration,
};

use serde_json::Value;

// 取回一个 JSON；连不上、超时或不是 200 时返回原因
pub fn get_json(url: &str, timeout: Duration) -> Result<Value, String> {
    let (host, port, path) = split(url).ok_or_else(|| format!("地址不对：{url}"))?;
    let mut stream = TcpStream::connect((host.as_str(), port)).map_err(|error| format!("连不上：{error}"))?;
    stream.set_read_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    stream.set_write_timeout(Some(timeout)).map_err(|error| error.to_string())?;
    write!(stream, "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n")
        .map_err(|error| format!("请求发不出去：{error}"))?;
    // 客户端应答后会主动断开（Connection: close），所以可以一直读到结束
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|error| format!("应答没有读完：{error}"))?;
    let text = String::from_utf8_lossy(&raw);
    let (headers, body) = text.split_once("\r\n\r\n").ok_or("应答的格式不对")?;
    let status = headers.lines().next().unwrap_or_default();
    if !status.contains(" 200 ") {
        return Err(format!("应答不是 200：{status}"));
    }
    // 应答没有写长度，内容是一段一段传过来的，要把分段标记去掉
    let body = if headers.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        dechunk(body.as_bytes()).ok_or("应答的分段内容不完整")?
    } else {
        body.as_bytes().to_vec()
    };
    serde_json::from_slice(&body).map_err(|error| format!("应答不是 JSON：{error}"))
}

// 每一段前面是十六进制的长度（后面可能带着用分号隔开的附加参数），最后用长度为 0 的一段表示结束
fn dechunk(mut bytes: &[u8]) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    loop {
        let end = bytes.windows(2).position(|pair| pair == b"\r\n")?;
        let length = std::str::from_utf8(&bytes[..end]).ok()?;
        let size = usize::from_str_radix(length.split(';').next()?.trim(), 16).ok()?;
        let rest = bytes.get(end + 2..)?;
        body.extend_from_slice(rest.get(..size)?);
        let after = rest.get(size..)?;
        if !after.starts_with(b"\r\n") {
            return None;
        }
        if size == 0 {
            return Some(body);
        }
        bytes = &after[2..];
    }
}

// http://127.0.0.1:4001/health 拆成主机、端口和路径
fn split(url: &str) -> Option<(String, u16, String)> {
    let rest = url.strip_prefix("http://")?;
    let (authority, path) = rest.split_once('/')?;
    let (host, port) = authority.rsplit_once(':')?;
    Some((host.to_string(), port.parse().ok()?, format!("/{path}")))
}

#[cfg(test)]
mod tests {
    use super::dechunk;

    #[test]
    fn joins_the_parts_of_a_chunked_body() {
        let raw = b"5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n";
        assert_eq!(dechunk(raw).as_deref(), Some(&b"hello world"[..]));
    }

    #[test]
    fn rejects_a_truncated_body() {
        assert!(dechunk(b"5\r\nhel").is_none());
        assert!(dechunk(b"5\r\nhello\r\n").is_none());
    }
}
