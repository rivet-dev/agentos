//! `O_TMPFILE` on mounted filesystems: the unnamed inode belongs to the mount
//! that owns the directory and can only be linked back into that mount.

use agentos_vm_kernel::command_registry::CommandDriver;
use agentos_vm_kernel::fd_table::O_RDWR;
use agentos_vm_kernel::kernel::{KernelVm, KernelVmConfig, VirtualProcessOptions};
use agentos_vm_kernel::mount_table::{MountOptions, MountTable};
use agentos_vm_kernel::permissions::Permissions;
use agentos_vm_kernel::vfs::{MemoryFileSystem, VirtualFileSystem};

const DRIVER: &str = "node";

fn kernel_with_test_mount() -> (KernelVm<MountTable>, u32) {
    let mut root = MemoryFileSystem::new();
    root.mkdir("/mnt/test", true).unwrap();
    let mut config = KernelVmConfig::new("unnamed-file-mounts");
    config.permissions = Permissions::allow_all();
    config.user.uid = Some(0);
    config.user.gid = Some(0);
    let mut kernel = KernelVm::new(MountTable::new(root), config);
    kernel
        .mount_filesystem(
            "/mnt/test",
            MemoryFileSystem::new(),
            MountOptions::new("memory"),
        )
        .unwrap();
    kernel
        .register_driver(CommandDriver::new(DRIVER, [DRIVER]))
        .unwrap();
    let pid = kernel
        .create_virtual_process(
            DRIVER,
            DRIVER,
            DRIVER,
            Vec::new(),
            VirtualProcessOptions::default(),
        )
        .unwrap()
        .pid();
    (kernel, pid)
}

#[test]
fn unnamed_file_on_a_mount_links_into_that_mount_under_one_identity() {
    let (mut kernel, pid) = kernel_with_test_mount();
    let mount_dev = kernel.stat("/mnt/test").unwrap().dev;
    assert_ne!(mount_dev, kernel.stat("/").unwrap().dev);

    let fd = kernel
        .fd_open_tmpfile(DRIVER, pid, "/mnt/test", O_RDWR, 0o600, true)
        .unwrap();
    assert_eq!(
        kernel.fd_write(DRIVER, pid, fd, &[0xab; 4096]).unwrap(),
        4096
    );
    let unnamed = kernel.dev_fd_stat(DRIVER, pid, fd).unwrap();
    assert_eq!(
        (unnamed.dev, unnamed.nlink, unnamed.size),
        (mount_dev, 0, 4096)
    );
    assert!(kernel
        .read_dir("/mnt/test")
        .unwrap()
        .iter()
        .all(|name| name == "." || name == ".."));

    kernel
        .fd_link_tmpfile_for_process(DRIVER, pid, fd, "/mnt/test/linked")
        .unwrap();
    let linked = kernel.stat("/mnt/test/linked").unwrap();
    assert_eq!((linked.dev, linked.ino), (unnamed.dev, unnamed.ino));
    assert_eq!((linked.nlink, linked.size), (1, 4096));
    let after_link = kernel.dev_fd_stat(DRIVER, pid, fd).unwrap();
    assert_eq!((after_link.ino, after_link.nlink), (unnamed.ino, 1));

    // The descriptor now writes through the linked inode.
    kernel.fd_write(DRIVER, pid, fd, b"tail").unwrap();
    let content = kernel
        .read_file_for_process(DRIVER, pid, "/mnt/test/linked")
        .unwrap();
    assert_eq!(content.len(), 4100);
    assert_eq!(&content[4096..], b"tail");
}

#[test]
fn unnamed_file_on_a_mount_follows_linux_link_errors() {
    let (mut kernel, pid) = kernel_with_test_mount();

    let fd = kernel
        .fd_open_tmpfile(DRIVER, pid, "/mnt/test", O_RDWR, 0o600, true)
        .unwrap();
    assert_eq!(
        kernel
            .fd_link_tmpfile_for_process(DRIVER, pid, fd, "/on-root")
            .unwrap_err()
            .code(),
        "EXDEV"
    );
    assert!(kernel.stat("/on-root").is_err());
    // The failed cross-mount link leaves the unnamed file usable.
    kernel
        .fd_link_tmpfile_for_process(DRIVER, pid, fd, "/mnt/test/kept")
        .unwrap();

    // O_TMPFILE | O_EXCL files can never be linked.
    let exclusive = kernel
        .fd_open_tmpfile(DRIVER, pid, "/mnt/test", O_RDWR, 0o600, false)
        .unwrap();
    assert_eq!(
        kernel
            .fd_link_tmpfile_for_process(DRIVER, pid, exclusive, "/mnt/test/excl")
            .unwrap_err()
            .code(),
        "ENOENT"
    );
    assert!(kernel.stat("/mnt/test/excl").is_err());
}

#[test]
fn unnamed_file_links_through_its_proc_fd_link() {
    let (mut kernel, pid) = kernel_with_test_mount();
    let fd = kernel
        .fd_open_tmpfile(DRIVER, pid, "/mnt/test", O_RDWR, 0o600, true)
        .unwrap();
    kernel.fd_write(DRIVER, pid, fd, b"via proc").unwrap();
    let unnamed = kernel.dev_fd_stat(DRIVER, pid, fd).unwrap();

    // linkat(AT_FDCWD, "/proc/self/fd/N", AT_FDCWD, path, AT_SYMLINK_FOLLOW)
    kernel
        .link_following_for_process(
            DRIVER,
            pid,
            &format!("/proc/self/fd/{fd}"),
            "/mnt/test/via-proc",
        )
        .unwrap();
    let linked = kernel.stat("/mnt/test/via-proc").unwrap();
    assert_eq!((linked.ino, linked.nlink), (unnamed.ino, 1));
    assert_eq!(
        kernel
            .read_file_for_process(DRIVER, pid, "/mnt/test/via-proc")
            .unwrap(),
        b"via proc"
    );

    let exclusive = kernel
        .fd_open_tmpfile(DRIVER, pid, "/mnt/test", O_RDWR, 0o600, false)
        .unwrap();
    assert_eq!(
        kernel
            .link_following_for_process(
                DRIVER,
                pid,
                &format!("/proc/{pid}/fd/{exclusive}"),
                "/mnt/test/excl-via-proc",
            )
            .unwrap_err()
            .code(),
        "ENOENT"
    );
}
