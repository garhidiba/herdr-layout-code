//! Orders strings as `sort` and shell globs do in the caller's locale (`strcoll` under LC_COLLATE from
//! the environment), so the repo list and the folder listing cut match the mods' shell scripts.

use std::cmp::Ordering;
use std::ffi::{c_char, c_int, CString};
use std::sync::Once;

#[cfg(any(target_os = "macos", windows))]
const LC_COLLATE: c_int = 1;
#[cfg(not(any(target_os = "macos", windows)))]
const LC_COLLATE: c_int = 3;

extern "C" {
    fn setlocale(category: c_int, locale: *const c_char) -> *mut c_char;
    fn strcoll(a: *const c_char, b: *const c_char) -> c_int;
}

pub fn compare(a: &str, b: &str) -> Ordering {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        // SAFETY: called once via `Once` before any `strcoll`, passing a valid static NUL-terminated empty string
        // to select the environment's `LC_COLLATE` locale.
        unsafe {
            setlocale(LC_COLLATE, c"".as_ptr());
        }
    });
    match (CString::new(a), CString::new(b)) {
        (Ok(x), Ok(y)) => {
            // SAFETY: `x` and `y` are valid NUL-terminated C strings that remain alive for the duration of `strcoll`.
            let ord = unsafe { strcoll(x.as_ptr(), y.as_ptr()) };
            ord.cmp(&0).then_with(|| a.cmp(b))
        }
        _ => a.cmp(b),
    }
}
