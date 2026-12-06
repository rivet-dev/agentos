use crate::engine::error::{VfsError, VfsResult};
use crate::engine::types::{
    BlockKey, ChunkEdit, ChunkRange, ChunkRef, CreateInodeAttrs, DentryStat, InodeMeta, InodePatch,
    SnapshotId,
};
use async_trait::async_trait;

#[async_trait]
pub trait MetadataStore: Send + Sync {
    async fn resolve(&self, path: &str) -> VfsResult<InodeMeta>;
    async fn resolve_parent(&self, path: &str) -> VfsResult<(InodeMeta, String)>;
    async fn lstat(&self, path: &str) -> VfsResult<InodeMeta>;
    async fn list_dir(&self, ino: u64) -> VfsResult<Vec<DentryStat>>;

    async fn create(
        &self,
        parent: u64,
        name: &str,
        attrs: CreateInodeAttrs,
    ) -> VfsResult<InodeMeta>;
    async fn link(&self, parent: u64, name: &str, target: u64) -> VfsResult<()>;
    /// Reserve an inode number for an unnamed (`O_TMPFILE`) file without
    /// creating an inode or a directory entry. Stores that cannot reserve
    /// identities report `EOPNOTSUPP`, which `open(O_TMPFILE)` surfaces as-is.
    async fn reserve_ino(&self) -> VfsResult<u64> {
        Err(VfsError::eopnotsupp(
            "this metadata store does not support unnamed files",
        ))
    }
    /// Create the regular-file inode `meta` under a number returned by
    /// [`MetadataStore::reserve_ino`] and name it `parent/name`. The inode
    /// starts with one link. Fails with `EEXIST` if the name is taken and
    /// `ESTALE` if `meta.ino` was not reserved by this store or already exists.
    async fn create_reserved(
        &self,
        parent: u64,
        name: &str,
        meta: InodeMeta,
    ) -> VfsResult<InodeMeta> {
        let _ = (parent, name, meta);
        Err(VfsError::eopnotsupp(
            "this metadata store does not support unnamed files",
        ))
    }
    async fn remove(&self, parent: u64, name: &str) -> VfsResult<Vec<BlockKey>>;
    async fn rename(
        &self,
        src_parent: u64,
        src: &str,
        dst_parent: u64,
        dst: &str,
    ) -> VfsResult<Vec<BlockKey>>;
    async fn set_attr(&self, ino: u64, patch: InodePatch) -> VfsResult<Vec<BlockKey>>;
    async fn commit_write(
        &self,
        ino: u64,
        edits: Vec<ChunkEdit>,
        new_size: u64,
        allocated_extents: Vec<(u64, u64)>,
    ) -> VfsResult<Vec<BlockKey>>;

    async fn get_chunks(&self, ino: u64, range: ChunkRange) -> VfsResult<Vec<ChunkRef>>;

    async fn snapshot(&self, root: u64) -> VfsResult<SnapshotId>;
    async fn fork(&self, snap: SnapshotId) -> VfsResult<u64>;
    async fn gc(&self) -> VfsResult<Vec<BlockKey>>;

    async fn flush(&self) -> VfsResult<()> {
        Ok(())
    }
}
