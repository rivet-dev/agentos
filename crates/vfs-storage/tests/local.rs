use agentos_driver_tokio::{DriverConfig, TokioDriver};
use agentos_vfs_core::engine::engines::{ChunkedFs, ChunkedFsOptions};
use agentos_vfs_core::engine::mem::MemoryBlockStore;
use agentos_vfs_core::engine::{
    BlockKey, BlockStore, VirtualFileSystem, S_IFBLK, S_IFCHR, S_IFIFO,
};
use agentos_vfs_core::posix::MountedFileSystem;
use agentos_vfs_core::posix::{MemoryFileSystem, MountOptions, MountTable};
use agentos_vfs_storage::{FileBlockStore, MountedEngineFileSystem, SqliteMetadataStore};
use rusqlite::Connection;

fn test_runtime_context() -> agentos_driver_tokio::DriverHandle {
    TokioDriver::process(&DriverConfig::default())
        .expect("create test runtime")
        .handle()
}

#[tokio::test]
async fn file_block_store_persists_blocks() {
    let temp = tempfile::tempdir().unwrap();
    let store = FileBlockStore::new(temp.path()).unwrap();
    let key = BlockKey::from_content(b"persistent");
    store.put(&key, b"persistent").await.unwrap();
    assert_eq!(store.get(&key).await.unwrap(), b"persistent");

    let reopened = FileBlockStore::new(temp.path()).unwrap();
    assert_eq!(reopened.get(&key).await.unwrap(), b"persistent");
}

#[tokio::test]
async fn sqlite_store_installs_canonical_schema() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("schema.sqlite");
    let store = SqliteMetadataStore::open(&db).unwrap();
    assert!(store.has_schema().unwrap());
    drop(store);

    let connection = Connection::open(db).unwrap();
    let version: i64 = connection
        .query_row(
            "SELECT schema_version FROM agentos_fs_schema_version WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, 3);

    let mut statement = connection
        .prepare(
            "SELECT name, sql FROM sqlite_schema
             WHERE type = 'table' AND name LIKE 'agentos_fs_%'
             ORDER BY name",
        )
        .unwrap();
    let tables = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(
        tables
            .iter()
            .map(|(name, _)| name.as_str())
            .collect::<Vec<_>>(),
        vec![
            "agentos_fs_block_refs",
            "agentos_fs_chunks",
            "agentos_fs_dentries",
            "agentos_fs_inodes",
            "agentos_fs_schema_version",
            "agentos_fs_snapshots",
        ]
    );
    assert!(tables
        .iter()
        .all(|(_, sql)| sql.trim_end().ends_with("STRICT")));

    let legacy_count: i64 = connection
        .query_row(
            "SELECT COUNT(*) FROM sqlite_schema
             WHERE name IN ('inodes', 'dentries', 'chunks', 'block_refs', 'snapshots',
                            'agentos_schema_versions')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(legacy_count, 0);
}

#[test]
fn sqlite_store_strict_types_and_semantic_checks_reject_invalid_rows() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("constraints.sqlite");
    drop(SqliteMetadataStore::open(&db).unwrap());
    let connection = Connection::open(db).unwrap();

    assert!(connection
        .execute(
            "INSERT INTO agentos_fs_snapshots (snapshot_id, root_ino, created_ns)
             VALUES ('not-an-integer', 1, 0)",
            [],
        )
        .is_err());
    assert!(connection
        .execute(
            "INSERT INTO agentos_fs_snapshots (snapshot_id, root_ino, created_ns)
             VALUES (0, 1, 0)",
            [],
        )
        .is_err());
    assert!(connection
        .execute(
            "INSERT INTO agentos_fs_inodes
             (ino, kind, mode, uid, gid, size, nlink, atime_ns, mtime_ns, ctime_ns,
              birthtime_ns, storage_mode, storage_chunk_size, inline_content, symlink_target)
             VALUES (2, 9, 420, 0, 0, 0, 1, 0, 0, 0, 0, 0, NULL, NULL, NULL)",
            [],
        )
        .is_err());
    assert!(connection
        .execute(
            "INSERT INTO agentos_fs_inodes
             (ino, kind, mode, uid, gid, size, nlink, atime_ns, mtime_ns, ctime_ns,
              birthtime_ns, storage_mode, storage_chunk_size, inline_content, symlink_target)
             VALUES (2, 0, 420, 0, 0, 0, 1, 0, 0, 0, 0, 2, NULL, NULL, NULL)",
            [],
        )
        .is_err());
}

#[test]
fn sqlite_store_rejects_future_schema_versions() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("future.sqlite");
    let connection = Connection::open(&db).unwrap();
    connection
        .execute_batch(
            "CREATE TABLE agentos_fs_schema_version (
               singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
               schema_version INTEGER NOT NULL CHECK (schema_version >= 0)
             ) STRICT;
             INSERT INTO agentos_fs_schema_version (singleton, schema_version) VALUES (1, 4);",
        )
        .unwrap();
    drop(connection);

    let error = SqliteMetadataStore::open(db)
        .err()
        .expect("future schema must be rejected");
    assert!(error
        .message()
        .contains("version 4; latest supported version is 3"));
}

#[test]
fn sqlite_store_migrates_v2_dentries_to_all_supported_inode_kinds() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("v2.sqlite");
    drop(SqliteMetadataStore::open(&db).unwrap());

    let connection = Connection::open(&db).unwrap();
    connection
        .execute_batch(
            "DROP INDEX agentos_fs_dentries_parent;
             ALTER TABLE agentos_fs_dentries RENAME TO agentos_fs_dentries_v3;
             CREATE TABLE agentos_fs_dentries (
               parent_ino INTEGER NOT NULL CHECK (parent_ino > 0),
               name TEXT NOT NULL CHECK (length(name) > 0),
               child_ino INTEGER NOT NULL CHECK (child_ino > 0),
               kind INTEGER NOT NULL CHECK (kind IN (0, 1, 2)),
               PRIMARY KEY (parent_ino, name)
             ) STRICT;
             INSERT INTO agentos_fs_dentries (parent_ino, name, child_ino, kind)
               SELECT parent_ino, name, child_ino, kind FROM agentos_fs_dentries_v3;
             DROP TABLE agentos_fs_dentries_v3;
             CREATE INDEX agentos_fs_dentries_parent ON agentos_fs_dentries(parent_ino);
             UPDATE agentos_fs_schema_version SET schema_version = 2 WHERE singleton = 1;",
        )
        .unwrap();
    drop(connection);

    drop(SqliteMetadataStore::open(&db).unwrap());
    let connection = Connection::open(&db).unwrap();
    let version: i64 = connection
        .query_row(
            "SELECT schema_version FROM agentos_fs_schema_version WHERE singleton = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let dentry_sql: String = connection
        .query_row(
            "SELECT sql FROM sqlite_schema WHERE name = 'agentos_fs_dentries'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(version, 3);
    assert!(dentry_sql.contains("kind IN (0, 1, 2, 3, 4, 5)"));
}

#[tokio::test]
async fn sqlite_store_reopens_persisted_metadata() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let blocks = MemoryBlockStore::new();

    {
        let metadata = SqliteMetadataStore::open(&db).unwrap();
        let fs = ChunkedFs::with_options(
            metadata,
            blocks.clone(),
            ChunkedFsOptions {
                inline_threshold: 1,
                chunk_size: 4,
                ..ChunkedFsOptions::default()
            },
        );
        fs.mkdir("/dir", false).await.unwrap();
        fs.write_file("/dir/file", b"persisted").await.unwrap();
        fs.set_xattr("/dir/file", "user.persisted", b"xattr", 0, true)
            .await
            .unwrap();
    }

    let metadata = SqliteMetadataStore::open(&db).unwrap();
    let fs = ChunkedFs::with_options(
        metadata,
        blocks,
        ChunkedFsOptions {
            inline_threshold: 1,
            chunk_size: 4,
            ..ChunkedFsOptions::default()
        },
    );
    assert_eq!(fs.read_file("/dir/file").await.unwrap(), b"persisted");
    assert_eq!(fs.read_dir("/dir").await.unwrap(), vec!["file"]);
    assert_eq!(
        fs.get_xattr("/dir/file", "user.persisted", true)
            .await
            .unwrap(),
        b"xattr"
    );
}

#[tokio::test]
async fn sqlite_store_reopens_all_special_inode_kinds() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("special-inodes.sqlite");

    {
        let fs = ChunkedFs::new(
            SqliteMetadataStore::open(&db).unwrap(),
            MemoryBlockStore::new(),
        );
        fs.mkdir("/devices", false).await.unwrap();
        fs.mknod("/devices/char", S_IFCHR | 0o600, (1 << 8) | 3)
            .await
            .unwrap();
        fs.mknod("/devices/block", S_IFBLK | 0o640, (8 << 8) | 1)
            .await
            .unwrap();
        fs.mknod("/devices/fifo", S_IFIFO | 0o600, 0).await.unwrap();
    }

    let fs = ChunkedFs::new(
        SqliteMetadataStore::open(&db).unwrap(),
        MemoryBlockStore::new(),
    );
    assert_eq!(
        fs.stat("/devices/char").await.unwrap().mode & 0o170000,
        S_IFCHR
    );
    assert_eq!(
        fs.stat("/devices/block").await.unwrap().mode & 0o170000,
        S_IFBLK
    );
    assert_eq!(
        fs.stat("/devices/fifo").await.unwrap().mode & 0o170000,
        S_IFIFO
    );
}

#[tokio::test]
async fn sqlite_store_reopens_incremental_pwrite_overwrite_and_truncate() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");

    {
        let fs = ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            ChunkedFsOptions {
                inline_threshold: 1,
                chunk_size: 4,
                ..ChunkedFsOptions::default()
            },
        );
        fs.write_file("/file", b"abcdefghijkl").await.unwrap();
        fs.pwrite("/file", b"XY", 5).await.unwrap();
        fs.truncate("/file", 8).await.unwrap();
        assert_eq!(fs.read_file("/file").await.unwrap(), b"abcdeXYh");
    }

    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(&db).unwrap(),
        FileBlockStore::new(&block_root).unwrap(),
        ChunkedFsOptions {
            inline_threshold: 1,
            chunk_size: 4,
            ..ChunkedFsOptions::default()
        },
    );
    assert_eq!(fs.read_file("/file").await.unwrap(), b"abcdeXYh");
    assert_eq!(fs.stat("/file").await.unwrap().size, 8);
}

#[tokio::test]
async fn sqlite_store_preserves_truncated_chunk_prefix_during_sparse_growth() {
    let temp = tempfile::tempdir().unwrap();
    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(temp.path().join("metadata.sqlite")).unwrap(),
        FileBlockStore::new(temp.path().join("blocks")).unwrap(),
        ChunkedFsOptions {
            inline_threshold: 4096,
            chunk_size: 65536,
            ..ChunkedFsOptions::default()
        },
    );

    fs.write_file("/file", &vec![0x63; 65536]).await.unwrap();
    fs.truncate("/file", 1).await.unwrap();
    assert_eq!(fs.read_file("/file").await.unwrap(), b"c");

    fs.pwrite("/file", &vec![0x41; 65536], 65536).await.unwrap();
    assert_eq!(fs.pread("/file", 0, 1).await.unwrap(), b"c");
    assert_eq!(fs.pread("/file", 65536, 16).await.unwrap(), vec![0x41; 16]);
}

#[tokio::test]
async fn sqlite_store_commits_each_bounded_write_batch_atomically() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");
    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(&db).unwrap(),
        FileBlockStore::new(&block_root).unwrap(),
        ChunkedFsOptions {
            inline_threshold: 1,
            chunk_size: 4,
            ..ChunkedFsOptions::default()
        },
    );
    fs.write_file("/file", b"").await.unwrap();
    for index in 0..255_u64 {
        fs.pwrite("/file", &[index as u8; 4], index * 4)
            .await
            .unwrap();
    }

    let reopen = || {
        ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            ChunkedFsOptions {
                inline_threshold: 1,
                chunk_size: 4,
                ..ChunkedFsOptions::default()
            },
        )
    };
    assert_eq!(reopen().stat("/file").await.unwrap().size, 4);

    fs.pwrite("/file", &[255; 4], 255 * 4).await.unwrap();
    let reopened = reopen();
    let bytes = reopened.read_file("/file").await.unwrap();
    assert_eq!(bytes.len(), 1024);
    assert_eq!(&bytes[..4], &[0; 4]);
    assert_eq!(&bytes[1020..], &[255; 4]);
}

#[tokio::test]
async fn chunked_local_sync_flushes_pending_metadata_for_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");
    let options = ChunkedFsOptions {
        inline_threshold: 1,
        chunk_size: 4,
        ..ChunkedFsOptions::default()
    };

    {
        let fs = ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            options.clone(),
        );
        fs.write_file("/file", b"abcdefgh").await.unwrap();
    }

    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(&db).unwrap(),
        FileBlockStore::new(&block_root).unwrap(),
        options.clone(),
    );
    fs.pwrite("/file", b"ijkl", 8).await.unwrap();

    let reopen = || {
        ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            options.clone(),
        )
    };
    assert_eq!(reopen().stat("/file").await.unwrap().size, 8);

    fs.sync("/file").await.unwrap();
    let reopened = reopen();
    assert_eq!(reopened.stat("/file").await.unwrap().size, 12);
    assert_eq!(reopened.read_file("/file").await.unwrap(), b"abcdefghijkl");
}

#[tokio::test]
async fn sqlite_store_persists_sparse_allocation_extents() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");

    {
        let fs = ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            ChunkedFsOptions {
                inline_threshold: 1,
                chunk_size: 4096,
                ..ChunkedFsOptions::default()
            },
        );
        fs.write_file("/sparse", b"").await.unwrap();
        fs.pwrite("/sparse", &vec![b'x'; 50 * 1024], 1_600 * 1024)
            .await
            .unwrap();
        assert_eq!(fs.stat("/sparse").await.unwrap().blocks, 100);
    }

    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(&db).unwrap(),
        FileBlockStore::new(&block_root).unwrap(),
        ChunkedFsOptions {
            inline_threshold: 1,
            chunk_size: 4096,
            ..ChunkedFsOptions::default()
        },
    );
    let stat = fs.stat("/sparse").await.unwrap();
    assert_eq!(stat.size, 1_650 * 1024);
    assert_eq!(stat.blocks, 100);
}

#[tokio::test]
async fn sqlite_store_reopens_many_incremental_creates() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");

    {
        let fs = ChunkedFs::new(
            SqliteMetadataStore::open(&db).unwrap(),
            MemoryBlockStore::new(),
        );
        fs.mkdir("/many", false).await.unwrap();
        for index in 0..1_000 {
            fs.write_file(&format!("/many/file-{index}"), b"")
                .await
                .unwrap();
        }
    }

    let fs = ChunkedFs::new(
        SqliteMetadataStore::open(&db).unwrap(),
        MemoryBlockStore::new(),
    );
    assert_eq!(fs.read_dir("/many").await.unwrap().len(), 1_000);
}

#[tokio::test]
async fn chunked_local_reopens_and_cleans_stale_blocks() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");
    let stale_key = BlockKey::from_content(b"efgh");

    {
        let metadata = SqliteMetadataStore::open(&db).unwrap();
        let blocks = FileBlockStore::new(&block_root).unwrap();
        let fs = ChunkedFs::with_options(
            metadata,
            blocks,
            ChunkedFsOptions {
                inline_threshold: 1,
                chunk_size: 4,
                ..ChunkedFsOptions::default()
            },
        );
        fs.write_file("/file", b"abcdefgh").await.unwrap();
    }

    let metadata = SqliteMetadataStore::open(&db).unwrap();
    let blocks = FileBlockStore::new(&block_root).unwrap();
    let fs = ChunkedFs::with_options(
        metadata,
        blocks.clone(),
        ChunkedFsOptions {
            inline_threshold: 1,
            chunk_size: 4,
            ..ChunkedFsOptions::default()
        },
    );

    assert_eq!(fs.read_file("/file").await.unwrap(), b"abcdefgh");
    fs.truncate("/file", 5).await.unwrap();
    assert_eq!(fs.read_file("/file").await.unwrap(), b"abcde");
    assert!(!blocks.exists(&stale_key).await.unwrap());
}

#[test]
fn chunked_local_mounted_adapter_creates_exclusive_files_with_modes() {
    let temp = tempfile::tempdir().unwrap();
    let fs = ChunkedFs::new(
        SqliteMetadataStore::open(temp.path().join("metadata.sqlite")).unwrap(),
        FileBlockStore::new(temp.path().join("blocks")).unwrap(),
    );
    let mut mounted = MountedEngineFileSystem::with_runtime_context(fs, test_runtime_context());

    mounted.mkdir("/nested", false).unwrap();
    mounted
        .create_file_exclusive_with_mode("/at-root", Vec::new(), Some(0o600))
        .unwrap();
    mounted
        .create_file_exclusive_with_mode("/nested/file", Vec::new(), Some(0o640))
        .unwrap();

    assert_eq!(mounted.stat("/at-root").unwrap().mode & 0o777, 0o600);
    assert_eq!(mounted.stat("/nested/file").unwrap().mode & 0o777, 0o640);
}

#[test]
fn chunked_local_mounted_adapter_preserves_sparse_pwrite_allocation() {
    let temp = tempfile::tempdir().unwrap();
    let fs = ChunkedFs::new(
        SqliteMetadataStore::open(temp.path().join("metadata.sqlite")).unwrap(),
        FileBlockStore::new(temp.path().join("blocks")).unwrap(),
    );
    let mut mounted = MountedEngineFileSystem::with_runtime_context(fs, test_runtime_context());

    mounted.write_file("/sparse", Vec::new()).unwrap();
    mounted
        .pwrite("/sparse", vec![b'x'; 50 * 1024], 1_600 * 1024)
        .unwrap();

    let stat = mounted.stat("/sparse").unwrap();
    assert_eq!(stat.size, 1_650 * 1024);
    assert_eq!(stat.blocks, 100);
}

#[test]
fn chunked_local_mount_table_preserves_sparse_pwrite_allocation() {
    let temp = tempfile::tempdir().unwrap();
    let fs = ChunkedFs::new(
        SqliteMetadataStore::open(temp.path().join("metadata.sqlite")).unwrap(),
        FileBlockStore::new(temp.path().join("blocks")).unwrap(),
    );
    let mounted = MountedEngineFileSystem::with_runtime_context(fs, test_runtime_context());
    let mut table = MountTable::new(MemoryFileSystem::new());
    agentos_vfs_core::posix::VirtualFileSystem::mkdir(&mut table, "/mnt", false).unwrap();
    table
        .mount_boxed(
            "/mnt",
            Box::new(mounted),
            MountOptions::new("chunked_local"),
        )
        .unwrap();

    agentos_vfs_core::posix::VirtualFileSystem::write_file(&mut table, "/mnt/sparse", Vec::new())
        .unwrap();
    agentos_vfs_core::posix::VirtualFileSystem::pwrite(
        &mut table,
        "/mnt/sparse",
        vec![b'x'; 50 * 1024],
        1_600 * 1024,
    )
    .unwrap();

    let stat = agentos_vfs_core::posix::VirtualFileSystem::stat(&mut table, "/mnt/sparse").unwrap();
    assert_eq!(stat.size, 1_650 * 1024);
    assert_eq!(stat.blocks, 100);
}

fn unnamed_image<'a>(
    data: &'a [u8],
    xattrs: &'a std::collections::BTreeMap<String, Vec<u8>>,
) -> agentos_vfs_core::engine::UnnamedFileImage<'a> {
    agentos_vfs_core::engine::UnnamedFileImage {
        mode: 0o640,
        uid: 1000,
        gid: 2000,
        atime: agentos_vfs_core::engine::Timespec {
            sec: 1_700_000_000,
            nsec: 5,
        },
        mtime: agentos_vfs_core::engine::Timespec {
            sec: 1_700_000_100,
            nsec: 7,
        },
        birthtime: agentos_vfs_core::engine::Timespec {
            sec: 1_700_000_000,
            nsec: 0,
        },
        data,
        xattrs,
    }
}

/// chunked_local: SQLite metadata plus file blocks, as the plugin builds it.
#[tokio::test]
async fn chunked_local_links_unnamed_files_durably() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");
    let options = ChunkedFsOptions {
        inline_threshold: 16,
        chunk_size: 32,
        ..ChunkedFsOptions::default()
    };
    let chunked: Vec<u8> = (0..100_u8).collect();
    let xattrs = std::collections::BTreeMap::from([(String::from("user.k"), b"v".to_vec())]);
    let (inline_ino, chunked_ino) = {
        let fs = ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            options.clone(),
        );
        fs.mkdir("/dir", false).await.unwrap();
        fs.write_file("/dir/occupied", b"old").await.unwrap();
        assert_eq!(
            fs.reserve_unnamed_inode("/dir/occupied")
                .await
                .unwrap_err()
                .code(),
            "ENOTDIR"
        );

        let inline_ino = fs.reserve_unnamed_inode("/dir").await.unwrap();
        let chunked_ino = fs.reserve_unnamed_inode("/dir").await.unwrap();
        assert_ne!(inline_ino, chunked_ino);
        assert_eq!(fs.read_dir("/dir").await.unwrap(), vec!["occupied"]);

        let error = fs
            .link_unnamed_inode(
                chunked_ino,
                "/dir/occupied",
                unnamed_image(&chunked, &xattrs),
            )
            .await
            .unwrap_err();
        assert_eq!(error.code(), "EEXIST");
        assert_eq!(fs.read_file("/dir/occupied").await.unwrap(), b"old");

        fs.link_unnamed_inode(inline_ino, "/dir/inline", unnamed_image(b"small", &xattrs))
            .await
            .unwrap();
        fs.link_unnamed_inode(
            chunked_ino,
            "/dir/chunked",
            unnamed_image(&chunked, &xattrs),
        )
        .await
        .unwrap();
        assert_eq!(
            fs.link_unnamed_inode(chunked_ino, "/dir/again", unnamed_image(&chunked, &xattrs))
                .await
                .unwrap_err()
                .code(),
            "ESTALE"
        );
        (inline_ino, chunked_ino)
    };

    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(&db).unwrap(),
        FileBlockStore::new(&block_root).unwrap(),
        options,
    );
    for (path, ino, content) in [
        ("/dir/inline", inline_ino, b"small".to_vec()),
        ("/dir/chunked", chunked_ino, chunked.clone()),
    ] {
        let stat = fs.stat(path).await.unwrap();
        assert_eq!(stat.ino, ino);
        assert_eq!(stat.nlink, 1);
        assert_eq!(stat.mode & 0o7777, 0o640);
        assert_eq!((stat.uid, stat.gid), (1000, 2000));
        assert_eq!(stat.mtime.sec, 1_700_000_100);
        assert_eq!(stat.mtime.nsec, 7);
        assert_eq!(fs.read_file(path).await.unwrap(), content);
        assert_eq!(fs.get_xattr(path, "user.k", true).await.unwrap(), b"v");
    }
    // A fresh reservation after reopening never reuses a published identity.
    let next = fs.reserve_unnamed_inode("/dir").await.unwrap();
    assert!(next > chunked_ino);
}

/// Unlink, hard link, and rename persist only the rows they touch; reopening
/// must still see exactly the in-memory namespace, inode, and block state.
#[tokio::test]
async fn sqlite_store_persists_namespace_changes_incrementally() {
    let temp = tempfile::tempdir().unwrap();
    let db = temp.path().join("metadata.sqlite");
    let block_root = temp.path().join("blocks");
    let options = ChunkedFsOptions {
        inline_threshold: 4,
        chunk_size: 8,
        ..ChunkedFsOptions::default()
    };
    let shared = b"0123456789abcdef".to_vec();
    {
        let fs = ChunkedFs::with_options(
            SqliteMetadataStore::open(&db).unwrap(),
            FileBlockStore::new(&block_root).unwrap(),
            options.clone(),
        );
        fs.mkdir("/dir", false).await.unwrap();
        fs.mkdir("/dir/sub", false).await.unwrap();
        fs.write_file("/dir/a", &shared).await.unwrap();
        fs.write_file("/dir/c", b"replacement-data").await.unwrap();
        fs.write_file("/dir/doomed", b"zzzzzzzzzzzzzzzz")
            .await
            .unwrap();
        fs.link("/dir/a", "/dir/b").await.unwrap();
        // Replace one name of a hard-linked inode; the inode survives via /dir/a.
        fs.rename("/dir/c", "/dir/b").await.unwrap();
        // Last link of an inode with unique blocks: its chunks and refs go.
        fs.remove_file("/dir/doomed").await.unwrap();
        fs.rename("/dir/sub", "/moved").await.unwrap();
        fs.remove_dir("/moved").await.unwrap();
        fs.link("/dir/a", "/dir/a2").await.unwrap();
        fs.remove_file("/dir/a").await.unwrap();
    }

    let fs = ChunkedFs::with_options(
        SqliteMetadataStore::open(&db).unwrap(),
        FileBlockStore::new(&block_root).unwrap(),
        options,
    );
    let mut names = fs.read_dir("/dir").await.unwrap();
    names.sort();
    assert_eq!(names, vec!["a2", "b"]);
    assert!(!fs.exists("/moved").await);
    assert_eq!(fs.read_file("/dir/a2").await.unwrap(), shared);
    assert_eq!(fs.stat("/dir/a2").await.unwrap().nlink, 1);
    assert_eq!(fs.read_file("/dir/b").await.unwrap(), b"replacement-data");

    let connection = Connection::open(&db).unwrap();
    let count = |sql: &str| -> i64 { connection.query_row(sql, [], |row| row.get(0)).unwrap() };
    // Only the shared inode and the replacement remain as regular files.
    assert_eq!(
        count("SELECT COUNT(*) FROM agentos_fs_inodes WHERE kind = 0"),
        2
    );
    assert_eq!(count("SELECT COUNT(*) FROM agentos_fs_dentries"), 3);
    // Two chunks each for the two surviving 16-byte files.
    assert_eq!(count("SELECT COUNT(*) FROM agentos_fs_chunks"), 4);
    assert_eq!(count("SELECT COUNT(*) FROM agentos_fs_block_refs"), 4);
    assert_eq!(
        count("SELECT COUNT(*) FROM agentos_fs_chunks WHERE ino NOT IN (SELECT ino FROM agentos_fs_inodes)"),
        0
    );
}
