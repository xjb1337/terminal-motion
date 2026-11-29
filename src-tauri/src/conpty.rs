use std::collections::HashMap;
use std::ffi::{c_void, OsStr};
use std::fs::File;
use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};
use windows_sys::Win32::Foundation::{
    CloseHandle, HANDLE, INVALID_HANDLE_VALUE, S_OK,
};
use windows_sys::Win32::System::Console::{
    ClosePseudoConsole, CreatePseudoConsole, ResizePseudoConsole, COORD, HPCON,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, ResumeThread, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    EXTENDED_STARTUPINFO_PRESENT, INFINITE, LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

struct OwnedHandle(HANDLE);

unsafe impl Send for OwnedHandle {}
unsafe impl Sync for OwnedHandle {}

impl OwnedHandle {
    fn raw(&self) -> HANDLE {
        self.0
    }

    fn into_file(self) -> File {
        let raw = self.0;
        std::mem::forget(self);
        unsafe { File::from_raw_handle(raw) }
    }
}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

pub struct PseudoConsoleHandle {
    hpc: HPCON,
}

unsafe impl Send for PseudoConsoleHandle {}
unsafe impl Sync for PseudoConsoleHandle {}

impl PseudoConsoleHandle {
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let size = COORD {
            X: cols as i16,
            Y: rows as i16,
        };
        let hr = unsafe { ResizePseudoConsole(self.hpc, size) };
        if hr != S_OK {
            return Err(io::Error::other(format!("ResizePseudoConsole failed: 0x{hr:08x}")));
        }
        Ok(())
    }
}

impl Drop for PseudoConsoleHandle {
    fn drop(&mut self) {
        if self.hpc != 0 {
            unsafe {
                ClosePseudoConsole(self.hpc);
            }
        }
    }
}

pub struct ConPtyReader {
    file: File,
}

impl io::Read for ConPtyReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self.file.read(buf) {
            Ok(n) => Ok(n),
            Err(err) if err.raw_os_error() == Some(109) => Ok(0),
            Err(err) => Err(err),
        }
    }
}

pub struct ConPtyWriter {
    file: File,
}

impl io::Write for ConPtyWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.file.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

pub struct ConPtyProcess {
    handle: Arc<OwnedHandle>,
    job: Arc<Mutex<Option<OwnedHandle>>>,
}

impl ConPtyProcess {
    pub fn clone_killer(&self) -> ConPtyKiller {
        ConPtyKiller {
            handle: Arc::clone(&self.handle),
            job: Arc::clone(&self.job),
        }
    }

    pub fn wait(&self) -> i32 {
        unsafe {
            WaitForSingleObject(self.handle.raw(), INFINITE);
            let mut code: u32 = 0;
            if GetExitCodeProcess(self.handle.raw(), &mut code) != 0 {
                code as i32
            } else {
                0
            }
        }
    }
}

pub struct ConPtyKiller {
    handle: Arc<OwnedHandle>,
    job: Arc<Mutex<Option<OwnedHandle>>>,
}

impl ConPtyKiller {
    pub fn kill(&self) {
        if let Ok(mut guard) = self.job.lock() {
            if let Some(job_handle) = guard.take() {
                unsafe {
                    let _ = TerminateJobObject(job_handle.raw(), 1);
                }
                drop(job_handle);
            }
        }
        unsafe {
            let _ = TerminateProcess(self.handle.raw(), 1);
        }
    }
}

pub struct SpawnedConPty {
    pub pty: Arc<Mutex<Option<PseudoConsoleHandle>>>,
    pub reader: ConPtyReader,
    pub writer: ConPtyWriter,
    pub process: ConPtyProcess,
}

fn to_wide_null(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
}

pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

fn build_cmdline(executable: &str, args: &[String]) -> Vec<u16> {
    let mut cmdline = quote_windows_arg(executable);
    for arg in args {
        cmdline.push(' ');
        cmdline.push_str(&quote_windows_arg(arg));
    }
    to_wide_null(&cmdline)
}

fn build_env_block(env: &HashMap<String, String>) -> Vec<u16> {
    let mut pairs: Vec<(&String, &String)> = env.iter().collect();
    pairs.sort_by(|a, b| a.0.to_ascii_lowercase().cmp(&b.0.to_ascii_lowercase()));

    let mut block: Vec<u16> = Vec::new();
    for (k, v) in pairs {
        if k.is_empty() || k.contains('=') || k.contains('\0') || v.contains('\0') {
            continue;
        }
        block.extend(OsStr::new(k).encode_wide());
        block.push(b'=' as u16);
        block.extend(OsStr::new(v).encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

fn create_pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read_h: HANDLE = null_mut();
    let mut write_h: HANDLE = null_mut();
    let ok = unsafe { CreatePipe(&mut read_h, &mut write_h, null(), 0) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((OwnedHandle(read_h), OwnedHandle(write_h)))
}

pub fn spawn_conpty(
    executable: &str,
    args: &[String],
    cwd: &str,
    cols: u16,
    rows: u16,
    env: &HashMap<String, String>,
) -> io::Result<SpawnedConPty> {
    let (pty_in_read, pty_in_write) = create_pipe()?;
    let (pty_out_read, pty_out_write) = create_pipe()?;

    let mut hpc: HPCON = 0;
    let size = COORD {
        X: cols as i16,
        Y: rows as i16,
    };
    // flags = 0 matches node-pty & xterm.js: no INHERIT_CURSOR stall, no Win32 input mode mismatch.
    let hr = unsafe {
        CreatePseudoConsole(size, pty_in_read.raw(), pty_out_write.raw(), 0, &mut hpc)
    };
    if hr != S_OK {
        return Err(io::Error::other(format!(
            "CreatePseudoConsole failed: 0x{hr:08x}"
        )));
    }
    // ConPTY duplicated the pipe ends it owns; close our copies so EOF propagates when ConPTY closes.
    drop(pty_in_read);
    drop(pty_out_write);

    let pty_handle = PseudoConsoleHandle { hpc };

    let mut attr_size: usize = 0;
    unsafe {
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut attr_size);
    }
    let mut attr_buf = vec![0u8; attr_size.max(64)];
    let attr_list = attr_buf.as_mut_ptr() as LPPROC_THREAD_ATTRIBUTE_LIST;

    let init_ok =
        unsafe { InitializeProcThreadAttributeList(attr_list, 1, 0, &mut attr_size) };
    if init_ok == 0 {
        return Err(io::Error::last_os_error());
    }

    struct AttrGuard(LPPROC_THREAD_ATTRIBUTE_LIST);
    impl Drop for AttrGuard {
        fn drop(&mut self) {
            unsafe {
                DeleteProcThreadAttributeList(self.0);
            }
        }
    }
    let _attr_guard = AttrGuard(attr_list);

    let upd_ok = unsafe {
        UpdateProcThreadAttribute(
            attr_list,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
            pty_handle.hpc as *const c_void,
            size_of::<HPCON>(),
            null_mut(),
            null_mut(),
        )
    };
    if upd_ok == 0 {
        return Err(io::Error::last_os_error());
    }

    let mut si: STARTUPINFOEXW = unsafe { zeroed() };
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    // Set STARTF_USESTDHANDLES with NULL handles so Windows attaches std streams to the
    // ConPTY instead of inheriting redirected parent pipes or passing INVALID_HANDLE_VALUE.
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = null_mut();
    si.StartupInfo.hStdOutput = null_mut();
    si.StartupInfo.hStdError = null_mut();
    si.lpAttributeList = attr_list;

    let job_handle = create_kill_on_close_job();

    let mut pi: PROCESS_INFORMATION = unsafe { zeroed() };
    let exe_w = to_wide_null(executable);
    let mut cmdline_w = build_cmdline(executable, args);
    let cwd_w = to_wide_null(cwd);
    let mut env_w = build_env_block(env);

    let created = unsafe {
        CreateProcessW(
            exe_w.as_ptr(),
            cmdline_w.as_mut_ptr(),
            null(),
            null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
            env_w.as_mut_ptr().cast(),
            cwd_w.as_ptr(),
            &si.StartupInfo,
            &mut pi,
        )
    };
    if created == 0 {
        return Err(io::Error::last_os_error());
    }

    let attached_job = if let Some(job) = job_handle {
        let assigned = unsafe { AssignProcessToJobObject(job.raw(), pi.hProcess) };
        if assigned != 0 {
            Some(job)
        } else {
            None
        }
    } else {
        None
    };

    unsafe {
        ResumeThread(pi.hThread);
        CloseHandle(pi.hThread);
    }

    Ok(SpawnedConPty {
        pty: Arc::new(Mutex::new(Some(pty_handle))),
        reader: ConPtyReader {
            file: pty_out_read.into_file(),
        },
        writer: ConPtyWriter {
            file: pty_in_write.into_file(),
        },
        process: ConPtyProcess {
            handle: Arc::new(OwnedHandle(pi.hProcess)),
            job: Arc::new(Mutex::new(attached_job)),
        },
    })
}

fn create_kill_on_close_job() -> Option<OwnedHandle> {
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return None;
    }
    let job = OwnedHandle(raw);
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let ok = unsafe {
        SetInformationJobObject(
            job.raw(),
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if ok == 0 {
        return None;
    }
    Some(job)
}
