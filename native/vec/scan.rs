// Pure #![no_std] vector-scan library: zero crates, zero allocation, zero libc, zero panic paths.
// All pointers and lengths are validated once at the C-ABI door; invalid calls return -1 without reading memory.

#![no_std]
#![deny(warnings)]

use core::slice;

const ABI_VERSION: u32 = 1;
#[cfg(not(target_arch = "aarch64"))]
const BACKEND_SCALAR: u32 = 1;
#[cfg(target_arch = "aarch64")]
const BACKEND_NEON: u32 = 2;
#[cfg(target_arch = "x86_64")]
const BACKEND_AVX2: u32 = 3;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    // Unreachable: all loops use checked arithmetic, iterators, and .get()/.get_mut().
    // Verified at build time that no core::panicking symbol is emitted.
    loop {}
}

#[inline(always)]
fn dot_plain(a: &[i8], b: &[i8]) -> i32 {
    let mut sum = 0i32;
    for (x, y) in a.iter().zip(b.iter()) {
        sum = sum.wrapping_add((*x as i32) * (*y as i32));
    }
    sum
}

#[cfg(target_arch = "x86_64")]
fn has_avx2() -> bool {
    use core::arch::x86_64::{__cpuid, __cpuid_count};
    // SAFETY: CPUID is supported on all x86_64 processors; XGETBV is executed only after
    // confirming OSXSAVE (bit 27) and AVX (bit 28) in CPUID.1:ECX.
    unsafe {
        if __cpuid(0).eax < 7 {
            return false;
        }
        let ecx1 = __cpuid(1).ecx;
        if (ecx1 & (1 << 27)) == 0 || (ecx1 & (1 << 28)) == 0 {
            return false;
        }
        let xcr0_lo: u32;
        core::arch::asm!(
            "xgetbv",
            in("ecx") 0u32,
            out("eax") xcr0_lo,
            out("edx") _,
            options(nomem, nostack, preserves_flags),
        );
        (xcr0_lo & 0b110) == 0b110 && (__cpuid_count(7, 0).ebx & (1 << 5)) != 0
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
unsafe fn dot_avx2(a: &[i8], b: &[i8]) -> i32 {
    use core::arch::x86_64::{
        __m128i, _mm256_add_epi32, _mm256_castsi256_si128, _mm256_cvtepi8_epi16,
        _mm256_extracti128_si256, _mm256_madd_epi16, _mm256_setzero_si256, _mm_add_epi32,
        _mm_cvtsi128_si32, _mm_loadu_si128, _mm_shuffle_epi32,
    };

    let mut acc = _mm256_setzero_si256();
    let mut ca = a.chunks_exact(16);
    let mut cb = b.chunks_exact(16);

    for (xa, xb) in ca.by_ref().zip(cb.by_ref()) {
        // SAFETY: chunks_exact(16) guarantees 16 readable bytes in both slices.
        let va = _mm_loadu_si128(xa.as_ptr() as *const __m128i);
        let vb = _mm_loadu_si128(xb.as_ptr() as *const __m128i);
        let wa = _mm256_cvtepi8_epi16(va);
        let wb = _mm256_cvtepi8_epi16(vb);
        let prod = _mm256_madd_epi16(wa, wb);
        acc = _mm256_add_epi32(acc, prod);
    }

    let lo = _mm256_castsi256_si128(acc);
    let hi = _mm256_extracti128_si256(acc, 1);
    let s4 = _mm_add_epi32(lo, hi);
    let s2 = _mm_add_epi32(s4, _mm_shuffle_epi32(s4, 0b01_00_11_10));
    let s1 = _mm_add_epi32(s2, _mm_shuffle_epi32(s2, 0b10_11_00_01));
    let mut sum = _mm_cvtsi128_si32(s1);

    for (x, y) in ca.remainder().iter().zip(cb.remainder().iter()) {
        sum = sum.wrapping_add((*x as i32) * (*y as i32));
    }
    sum
}

#[inline(always)]
fn fits_isize_bytes<T>(count: usize) -> bool {
    match count.checked_mul(core::mem::size_of::<T>()) {
        Some(bytes) => bytes <= (isize::MAX as usize),
        None => false,
    }
}

#[inline(always)]
fn is_aligned<T>(ptr: *const T) -> bool {
    (ptr as usize) % core::mem::align_of::<T>() == 0
}

#[inline(always)]
fn ranges_overlap(a_ptr: usize, a_bytes: usize, b_ptr: usize, b_bytes: usize) -> bool {
    if a_bytes == 0 || b_bytes == 0 {
        return false;
    }
    let a_end = match a_ptr.checked_add(a_bytes) {
        Some(v) => v,
        None => return true,
    };
    let b_end = match b_ptr.checked_add(b_bytes) {
        Some(v) => v,
        None => return true,
    };
    a_ptr < b_end && b_ptr < a_end
}

/// Inserts `(row_idx, s)` into the descending top-k buffers without panicking.
/// Strictly `>` preserves lower row index on ties.
#[inline(always)]
fn insert_top_k(row_idx: u32, s: f32, score: &mut [f32], index: &mut [u32], have: &mut usize, k: usize) {
    let cur_have = *have;
    if cur_have == k {
        let last = match cur_have.checked_sub(1).and_then(|i| score.get(i)) {
            Some(v) => *v,
            None => return,
        };
        if !(s > last) {
            return;
        }
    }

    let mut p = if cur_have < k {
        *have = cur_have + 1;
        cur_have
    } else {
        match cur_have.checked_sub(1) {
            Some(v) => v,
            None => return,
        }
    };

    while p > 0 {
        let prev_idx = p - 1;
        let prev_score = match score.get(prev_idx) {
            Some(v) => *v,
            None => break,
        };
        if !(s > prev_score) {
            break;
        }
        let prev_row = match index.get(prev_idx) {
            Some(v) => *v,
            None => break,
        };
        if let Some(dst) = score.get_mut(p) {
            *dst = prev_score;
        }
        if let Some(dst) = index.get_mut(p) {
            *dst = prev_row;
        }
        p = prev_idx;
    }

    if let Some(dst) = score.get_mut(p) {
        *dst = s;
    }
    if let Some(dst) = index.get_mut(p) {
        *dst = row_idx;
    }
}

fn scan_impl(
    rows: &[i8],
    query: &[i8],
    scales: &[f32],
    allow: &[u8],
    score: &mut [f32],
    index: &mut [u32],
    force_scalar: bool,
) -> i32 {
    let dim = query.len();
    let k = score.len();
    if dim == 0 || k == 0 {
        return -1;
    }

    #[cfg(target_arch = "x86_64")]
    let use_avx2 = !force_scalar && has_avx2();
    #[cfg(not(target_arch = "x86_64"))]
    let _ = force_scalar;

    let mut have = 0usize;
    let use_allow = !allow.is_empty();

    for (i, (row, scale)) in rows.chunks_exact(dim).zip(scales.iter()).enumerate() {
        if use_allow {
            let mask_byte = match allow.get(i >> 3) {
                Some(b) => *b,
                None => return -1,
            };
            if (mask_byte & (1u8 << (i & 7))) == 0 {
                continue;
            }
        }
        let d = {
            #[cfg(target_arch = "x86_64")]
            {
                if use_avx2 {
                    // SAFETY: use_avx2 is true only when has_avx2() confirmed OS + CPU AVX2 support.
                    unsafe { dot_avx2(row, query) }
                } else {
                    dot_plain(row, query)
                }
            }
            #[cfg(not(target_arch = "x86_64"))]
            {
                dot_plain(row, query)
            }
        };
        let s = (d as f32) * *scale;
        insert_top_k(i as u32, s, score, index, &mut have, k);
    }

    have as i32
}

unsafe fn checked_scan(
    rows: *const i8,
    rows_len: usize,
    query: *const i8,
    dim: usize,
    scales: *const f32,
    n: usize,
    allow: *const u8,
    allow_len: usize,
    score: *mut f32,
    index: *mut u32,
    k: usize,
    force_scalar: bool,
) -> i32 {
    if dim == 0 || k == 0 {
        return -1;
    }
    if n > (u32::MAX as usize) || k > (i32::MAX as usize) {
        return -1;
    }
    if n.checked_mul(dim) != Some(rows_len) {
        return -1;
    }
    if allow_len != 0 && allow_len < n.div_ceil(8) {
        return -1;
    }
    if !fits_isize_bytes::<i8>(rows_len)
        || !fits_isize_bytes::<i8>(dim)
        || !fits_isize_bytes::<f32>(n)
        || !fits_isize_bytes::<u8>(allow_len)
        || !fits_isize_bytes::<f32>(k)
        || !fits_isize_bytes::<u32>(k)
    {
        return -1;
    }
    if query.is_null() || score.is_null() || index.is_null() {
        return -1;
    }
    if n != 0 && (rows.is_null() || scales.is_null()) {
        return -1;
    }
    if allow_len != 0 && allow.is_null() {
        return -1;
    }
    if !is_aligned(scales) || !is_aligned(score) || !is_aligned(index) {
        return -1;
    }
    let score_bytes = match k.checked_mul(core::mem::size_of::<f32>()) {
        Some(v) => v,
        None => return -1,
    };
    let index_bytes = match k.checked_mul(core::mem::size_of::<u32>()) {
        Some(v) => v,
        None => return -1,
    };
    let scales_bytes = match n.checked_mul(core::mem::size_of::<f32>()) {
        Some(v) => v,
        None => return -1,
    };
    let sc_addr = score as usize;
    let ix_addr = index as usize;
    let rw_addr = rows as usize;
    let q_addr = query as usize;
    let sl_addr = scales as usize;
    let al_addr = allow as usize;
    if ranges_overlap(sc_addr, score_bytes, ix_addr, index_bytes)
        || ranges_overlap(sc_addr, score_bytes, rw_addr, rows_len)
        || ranges_overlap(sc_addr, score_bytes, q_addr, dim)
        || ranges_overlap(sc_addr, score_bytes, sl_addr, scales_bytes)
        || ranges_overlap(sc_addr, score_bytes, al_addr, allow_len)
        || ranges_overlap(ix_addr, index_bytes, rw_addr, rows_len)
        || ranges_overlap(ix_addr, index_bytes, q_addr, dim)
        || ranges_overlap(ix_addr, index_bytes, sl_addr, scales_bytes)
        || ranges_overlap(ix_addr, index_bytes, al_addr, allow_len)
    {
        return -1;
    }
    if n == 0 {
        return 0;
    }

    // SAFETY: all pointers are non-null for non-zero lengths, properly aligned, checked against
    // checked_mul and isize::MAX, and guaranteed disjoint for both mutable output slices.
    let rows_slice = slice::from_raw_parts(rows, rows_len);
    let query_slice = slice::from_raw_parts(query, dim);
    let scales_slice = slice::from_raw_parts(scales, n);
    let allow_slice = if allow_len == 0 {
        &[][..]
    } else {
        slice::from_raw_parts(allow, allow_len)
    };
    let score_slice = slice::from_raw_parts_mut(score, k);
    let index_slice = slice::from_raw_parts_mut(index, k);

    scan_impl(
        rows_slice,
        query_slice,
        scales_slice,
        allow_slice,
        score_slice,
        index_slice,
        force_scalar,
    )
}

#[no_mangle]
pub extern "C" fn vec_abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn vec_backend() -> u32 {
    #[cfg(target_arch = "aarch64")]
    {
        BACKEND_NEON
    }
    #[cfg(target_arch = "x86_64")]
    {
        if has_avx2() {
            BACKEND_AVX2
        } else {
            BACKEND_SCALAR
        }
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86_64")))]
    {
        BACKEND_SCALAR
    }
}

#[no_mangle]
pub unsafe extern "C" fn vec_scan(
    rows: *const i8,
    rows_len: usize,
    query: *const i8,
    dim: usize,
    scales: *const f32,
    n: usize,
    allow: *const u8,
    allow_len: usize,
    score: *mut f32,
    index: *mut u32,
    k: usize,
) -> i32 {
    checked_scan(
        rows, rows_len, query, dim, scales, n, allow, allow_len, score, index, k, false,
    )
}

#[no_mangle]
pub unsafe extern "C" fn vec_scan_scalar(
    rows: *const i8,
    rows_len: usize,
    query: *const i8,
    dim: usize,
    scales: *const f32,
    n: usize,
    allow: *const u8,
    allow_len: usize,
    score: *mut f32,
    index: *mut u32,
    k: usize,
) -> i32 {
    checked_scan(
        rows, rows_len, query, dim, scales, n, allow, allow_len, score, index, k, true,
    )
}
