use crate::core::SidecarCoreError;
use agentos_vm_kernel::root_fs::{
    FilesystemEntry, FilesystemEntryKind, RootFileSystem,
    RootFilesystemDescriptor as KernelRootFilesystemDescriptor,
    RootFilesystemMode as KernelRootFilesystemMode, RootFilesystemSnapshot,
};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

pub const MAX_VM_LAYERS: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VmLayerFork {
    pub checkpoint_layer_id: String,
    pub parent_layer_id: String,
    pub branch_layer_id: String,
}

#[derive(Debug)]
pub struct VmLayerStore {
    next_layer_id: u64,
    layers: BTreeMap<String, VmLayer>,
}

impl Default for VmLayerStore {
    fn default() -> Self {
        Self {
            next_layer_id: 1,
            layers: BTreeMap::new(),
        }
    }
}

#[derive(Debug)]
enum VmLayer {
    Writable(RootFileSystem),
    Snapshot(Arc<RootFilesystemSnapshot>),
    Overlay(VmOverlayLayer),
}

#[derive(Debug, Clone)]
struct VmOverlayLayer {
    mode: KernelRootFilesystemMode,
    upper_layer_id: Option<String>,
    lower_layer_ids: Vec<String>,
}

impl VmLayerStore {
    pub fn layer_count(&self) -> usize {
        self.layers.len()
    }

    pub fn create_writable_layer(&mut self) -> Result<String, SidecarCoreError> {
        self.ensure_layer_capacity()?;
        let filesystem = new_writable_layer()?;
        let layer_id = self.allocate_layer_id()?;
        self.layers
            .insert(layer_id.clone(), VmLayer::Writable(filesystem));
        Ok(layer_id)
    }

    pub fn seal_layer(&mut self, layer_id: &str) -> Result<String, SidecarCoreError> {
        let snapshot = match self.layers.get_mut(layer_id) {
            Some(VmLayer::Writable(filesystem)) => filesystem
                .snapshot()
                .map_err(|error| SidecarCoreError::new(format!("seal layer: {error}")))?,
            Some(VmLayer::Snapshot(_)) | Some(VmLayer::Overlay(_)) => {
                return Err(SidecarCoreError::new(format!(
                    "layer {layer_id} is not writable"
                )));
            }
            None => return Err(SidecarCoreError::new(format!("unknown layer: {layer_id}"))),
        };
        let sealed_layer_id = self.allocate_layer_id()?;
        match self
            .layers
            .remove(layer_id)
            .expect("layer should still exist after snapshot")
        {
            VmLayer::Writable(_) => {}
            VmLayer::Snapshot(_) | VmLayer::Overlay(_) => {
                return Err(SidecarCoreError::new(format!(
                    "layer {layer_id} is not writable"
                )));
            }
        }
        self.layers
            .insert(sealed_layer_id.clone(), VmLayer::Snapshot(Arc::new(snapshot)));
        Ok(sealed_layer_id)
    }

    pub fn import_snapshot(
        &mut self,
        snapshot: RootFilesystemSnapshot,
    ) -> Result<String, SidecarCoreError> {
        self.ensure_layer_capacity()?;
        let layer_id = self.allocate_layer_id()?;
        self.layers
            .insert(layer_id.clone(), VmLayer::Snapshot(Arc::new(snapshot)));
        Ok(layer_id)
    }

    pub fn export_snapshot(
        &mut self,
        layer_id: &str,
    ) -> Result<RootFilesystemSnapshot, SidecarCoreError> {
        materialize_vm_layer_snapshot(self, layer_id)
    }

    pub fn checkpoint_layer(&mut self, layer_id: &str) -> Result<String, SidecarCoreError> {
        self.ensure_layer_slots(1)?;
        let snapshot = materialize_vm_layer_snapshot_arc(self, layer_id)?;
        let checkpoint_id = self.allocate_layer_id()?;
        self.layers
            .insert(checkpoint_id.clone(), VmLayer::Snapshot(snapshot));
        Ok(checkpoint_id)
    }

    pub fn fork_layer(
        &mut self,
        layer_id: &str,
        mode: KernelRootFilesystemMode,
    ) -> Result<VmLayerFork, SidecarCoreError> {
        self.ensure_layer_slots(5)?;
        let snapshot = materialize_vm_layer_snapshot_arc(self, layer_id)?;
        let parent_fs = new_writable_layer()?;
        let branch_fs = new_writable_layer()?;

        let checkpoint_layer_id = self.allocate_layer_id()?;
        let parent_upper_id = self.allocate_layer_id()?;
        let branch_upper_id = self.allocate_layer_id()?;
        let parent_layer_id = self.allocate_layer_id()?;
        let branch_layer_id = self.allocate_layer_id()?;

        self.layers
            .insert(checkpoint_layer_id.clone(), VmLayer::Snapshot(snapshot));
        self.layers
            .insert(parent_upper_id.clone(), VmLayer::Writable(parent_fs));
        self.layers
            .insert(branch_upper_id.clone(), VmLayer::Writable(branch_fs));
        self.layers.insert(
            parent_layer_id.clone(),
            VmLayer::Overlay(VmOverlayLayer {
                mode,
                upper_layer_id: Some(parent_upper_id),
                lower_layer_ids: vec![checkpoint_layer_id.clone()],
            }),
        );
        self.layers.insert(
            branch_layer_id.clone(),
            VmLayer::Overlay(VmOverlayLayer {
                mode,
                upper_layer_id: Some(branch_upper_id),
                lower_layer_ids: vec![checkpoint_layer_id.clone()],
            }),
        );

        Ok(VmLayerFork {
            checkpoint_layer_id,
            parent_layer_id,
            branch_layer_id,
        })
    }

    pub fn restore_layer(
        &mut self,
        checkpoint_layer_id: &str,
        mode: KernelRootFilesystemMode,
    ) -> Result<String, SidecarCoreError> {
        if !matches!(
            self.layers.get(checkpoint_layer_id),
            Some(VmLayer::Snapshot(_))
        ) {
            return Err(SidecarCoreError::new(format!(
                "layer {checkpoint_layer_id} is not a checkpoint snapshot"
            )));
        }
        self.ensure_layer_slots(2)?;
        let upper_fs = new_writable_layer()?;
        let upper_id = self.allocate_layer_id()?;
        let restored_id = self.allocate_layer_id()?;

        self.layers
            .insert(upper_id.clone(), VmLayer::Writable(upper_fs));
        self.layers.insert(
            restored_id.clone(),
            VmLayer::Overlay(VmOverlayLayer {
                mode,
                upper_layer_id: Some(upper_id),
                lower_layer_ids: vec![checkpoint_layer_id.to_owned()],
            }),
        );
        Ok(restored_id)
    }

    pub fn layer_ref_count(&self, layer_id: &str) -> usize {
        self.layers
            .values()
            .filter_map(|layer| match layer {
                VmLayer::Overlay(overlay) => Some(overlay),
                VmLayer::Writable(_) | VmLayer::Snapshot(_) => None,
            })
            .map(|overlay| {
                let upper = usize::from(overlay.upper_layer_id.as_deref() == Some(layer_id));
                let lowers = overlay
                    .lower_layer_ids
                    .iter()
                    .filter(|id| id.as_str() == layer_id)
                    .count();
                upper + lowers
            })
            .sum()
    }

    pub fn release_layer(&mut self, layer_id: &str) -> Result<(), SidecarCoreError> {
        if !self.layers.contains_key(layer_id) {
            return Err(SidecarCoreError::new(format!("unknown layer: {layer_id}")));
        }
        let refs = self.layer_ref_count(layer_id);
        if refs > 0 {
            return Err(SidecarCoreError::new(format!(
                "layer {layer_id} is still referenced by {refs} overlay layer(s)"
            )));
        }
        self.layers.remove(layer_id);
        Ok(())
    }

    pub fn create_overlay_layer(
        &mut self,
        mode: KernelRootFilesystemMode,
        upper_layer_id: Option<String>,
        lower_layer_ids: Vec<String>,
    ) -> Result<String, SidecarCoreError> {
        self.ensure_layer_capacity()?;
        for layer_id in &lower_layer_ids {
            if !self.layers.contains_key(layer_id) {
                return Err(SidecarCoreError::new(format!(
                    "unknown lower layer: {layer_id}"
                )));
            }
        }
        if let Some(layer_id) = upper_layer_id.as_ref() {
            if !self.layers.contains_key(layer_id) {
                return Err(SidecarCoreError::new(format!(
                    "unknown upper layer: {layer_id}"
                )));
            }
        }

        let layer_id = self.allocate_layer_id()?;
        self.layers.insert(
            layer_id.clone(),
            VmLayer::Overlay(VmOverlayLayer {
                mode,
                upper_layer_id,
                lower_layer_ids,
            }),
        );
        Ok(layer_id)
    }

    fn ensure_layer_capacity(&self) -> Result<(), SidecarCoreError> {
        self.ensure_layer_slots(1)
    }

    fn ensure_layer_slots(&self, required: usize) -> Result<(), SidecarCoreError> {
        if self.layers.len().saturating_add(required) > MAX_VM_LAYERS {
            return Err(SidecarCoreError::new(format!(
                "VM layer limit exceeded: limit is {MAX_VM_LAYERS}"
            )));
        }
        Ok(())
    }

    fn allocate_layer_id(&mut self) -> Result<String, SidecarCoreError> {
        let layer_id = format!("layer-{}", self.next_layer_id);
        self.next_layer_id = self
            .next_layer_id
            .checked_add(1)
            .ok_or_else(|| SidecarCoreError::new("VM layer id overflow"))?;
        Ok(layer_id)
    }
}

fn new_writable_layer() -> Result<RootFileSystem, SidecarCoreError> {
    RootFileSystem::from_descriptor(KernelRootFilesystemDescriptor {
        mode: KernelRootFilesystemMode::Ephemeral,
        disable_default_base_layer: true,
        lowers: Vec::new(),
        bootstrap_entries: Vec::new(),
    })
    .map_err(|error| SidecarCoreError::new(format!("create writable layer: {error}")))
}

fn materialize_vm_layer_snapshot(
    layers: &mut VmLayerStore,
    layer_id: &str,
) -> Result<RootFilesystemSnapshot, SidecarCoreError> {
    let snapshot = materialize_vm_layer_snapshot_arc(layers, layer_id)?;
    Ok(Arc::try_unwrap(snapshot).unwrap_or_else(|shared| (*shared).clone()))
}

fn materialize_vm_layer_snapshot_arc(
    layers: &mut VmLayerStore,
    layer_id: &str,
) -> Result<Arc<RootFilesystemSnapshot>, SidecarCoreError> {
    materialize_vm_layer_snapshot_inner(layers, layer_id, &mut BTreeSet::new())
}

fn materialize_vm_layer_snapshot_inner(
    layers: &mut VmLayerStore,
    layer_id: &str,
    active: &mut BTreeSet<String>,
) -> Result<Arc<RootFilesystemSnapshot>, SidecarCoreError> {
    if !active.insert(layer_id.to_owned()) {
        return Err(SidecarCoreError::new(format!(
            "layer graph cycle detected at {layer_id}"
        )));
    }

    let result = if let Some(VmLayer::Snapshot(snapshot)) = layers.layers.get(layer_id) {
        Ok(Arc::clone(snapshot))
    } else if let Some(VmLayer::Overlay(overlay)) = layers.layers.get(layer_id) {
        let overlay = overlay.clone();
        let lowers = overlay
            .lower_layer_ids
            .iter()
            .map(|lower_id| {
                materialize_vm_layer_snapshot_inner(layers, lower_id, active)
                    .map(|shared| (*shared).clone())
            })
            .collect::<Result<Vec<_>, _>>()?;
        let bootstrap_entries = match overlay.upper_layer_id.as_deref() {
            Some(upper_layer_id) => {
                let upper = materialize_vm_layer_snapshot_inner(layers, upper_layer_id, active)?;
                dedupe_overlay_bootstrap_entries(&lowers, upper.entries.clone())
            }
            None => Vec::new(),
        };
        let mut root = RootFileSystem::from_descriptor(KernelRootFilesystemDescriptor {
            mode: overlay.mode,
            disable_default_base_layer: true,
            lowers,
            bootstrap_entries,
        })
        .map_err(|error| SidecarCoreError::new(format!("materialize overlay layer: {error}")))?;
        root.snapshot()
            .map(Arc::new)
            .map_err(|error| SidecarCoreError::new(format!("snapshot overlay layer: {error}")))
    } else if let Some(VmLayer::Writable(filesystem)) = layers.layers.get_mut(layer_id) {
        filesystem
            .snapshot()
            .map(Arc::new)
            .map_err(|error| SidecarCoreError::new(format!("snapshot writable layer: {error}")))
    } else {
        Err(SidecarCoreError::new(format!("unknown layer: {layer_id}")))
    };

    active.remove(layer_id);
    result
}

fn dedupe_overlay_bootstrap_entries(
    lowers: &[RootFilesystemSnapshot],
    upper_entries: Vec<FilesystemEntry>,
) -> Vec<FilesystemEntry> {
    let mut lower_paths = lowers
        .iter()
        .flat_map(|snapshot| snapshot.entries.iter().map(|entry| entry.path.clone()))
        .collect::<BTreeSet<_>>();

    upper_entries
        .into_iter()
        .filter(|entry| {
            if lower_paths.contains(&entry.path)
                && matches!(entry.kind, FilesystemEntryKind::Directory)
            {
                return false;
            }
            lower_paths.insert(entry.path.clone());
            true
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imports_exports_and_overlays_snapshots() {
        let mut layers = VmLayerStore::default();
        let lower = layers
            .import_snapshot(RootFilesystemSnapshot {
                entries: vec![FilesystemEntry::file("/value.txt", b"lower".to_vec())],
            })
            .expect("import lower");
        let upper = layers
            .import_snapshot(RootFilesystemSnapshot {
                entries: vec![FilesystemEntry::file("/extra.txt", b"upper".to_vec())],
            })
            .expect("import upper");
        let overlay = layers
            .create_overlay_layer(
                KernelRootFilesystemMode::Ephemeral,
                Some(upper),
                vec![lower],
            )
            .expect("create overlay");

        let snapshot = layers.export_snapshot(&overlay).expect("export overlay");
        assert!(snapshot
            .entries
            .iter()
            .any(|entry| entry.path == "/value.txt"));
        assert!(snapshot
            .entries
            .iter()
            .any(|entry| entry.path == "/extra.txt"));
    }

    #[test]
    fn sealing_non_writable_layer_is_rejected() {
        let mut layers = VmLayerStore::default();
        let layer = layers
            .import_snapshot(RootFilesystemSnapshot {
                entries: Vec::new(),
            })
            .expect("import snapshot");

        let error = layers
            .seal_layer(&layer)
            .expect_err("snapshot layer should not seal");
        assert!(error.to_string().contains("is not writable"));
    }

    #[test]
    fn fork_and_restore_isolate_branches_from_checkpoint() {
        let mut layers = VmLayerStore::default();
        let base = layers
            .import_snapshot(RootFilesystemSnapshot {
                entries: vec![FilesystemEntry::file("/shared.txt", b"base".to_vec())],
            })
            .expect("import base");

        let fork = layers
            .fork_layer(&base, KernelRootFilesystemMode::Ephemeral)
            .expect("fork layer");
        let parent_snap = layers
            .export_snapshot(&fork.parent_layer_id)
            .expect("export parent");
        let branch_snap = layers
            .export_snapshot(&fork.branch_layer_id)
            .expect("export branch");
        assert!(parent_snap
            .entries
            .iter()
            .any(|entry| entry.path == "/shared.txt"));
        assert!(branch_snap
            .entries
            .iter()
            .any(|entry| entry.path == "/shared.txt"));

        let restored = layers
            .restore_layer(
                &fork.checkpoint_layer_id,
                KernelRootFilesystemMode::Ephemeral,
            )
            .expect("restore layer");
        let restored_snap = layers
            .export_snapshot(&restored)
            .expect("export restored layer");
        assert!(restored_snap
            .entries
            .iter()
            .any(|entry| entry.path == "/shared.txt"));

        let reject = layers
            .restore_layer(&restored, KernelRootFilesystemMode::Ephemeral)
            .expect_err("overlay layer should not restore directly");
        assert!(reject.to_string().contains("is not a checkpoint snapshot"));
    }

    #[test]
    fn fork_rejects_atomically_when_layer_capacity_is_insufficient() {
        let mut layers = VmLayerStore::default();
        let mut last = String::new();
        for _ in 0..(MAX_VM_LAYERS - 2) {
            last = layers
                .import_snapshot(RootFilesystemSnapshot {
                    entries: Vec::new(),
                })
                .expect("fill layer store");
        }
        let before = layers.layer_count();
        let error = layers
            .fork_layer(&last, KernelRootFilesystemMode::Ephemeral)
            .expect_err("fork should require 5 free layer slots");
        assert!(error.to_string().contains("VM layer limit exceeded"));
        assert_eq!(layers.layer_count(), before);
    }

    #[test]
    fn checkpoint_shares_arc_allocation_and_release_respects_overlay_refs() {
        let mut layers = VmLayerStore::default();
        let base = layers
            .import_snapshot(RootFilesystemSnapshot {
                entries: vec![FilesystemEntry::file("/blob.bin", vec![7u8; 64])],
            })
            .expect("import base");
        let checkpoint = layers.checkpoint_layer(&base).expect("checkpoint base");

        let (Some(VmLayer::Snapshot(base_arc)), Some(VmLayer::Snapshot(cp_arc))) = (
            layers.layers.get(&base),
            layers.layers.get(&checkpoint),
        ) else {
            panic!("expected snapshot layers");
        };
        assert!(Arc::ptr_eq(base_arc, cp_arc));

        let restored = layers
            .restore_layer(&checkpoint, KernelRootFilesystemMode::Ephemeral)
            .expect("restore checkpoint");
        assert_eq!(layers.layer_ref_count(&checkpoint), 1);
        assert!(layers.release_layer(&checkpoint).is_err());

        layers.release_layer(&restored).expect("release overlay");
        assert_eq!(layers.layer_ref_count(&checkpoint), 0);
        layers
            .release_layer(&checkpoint)
            .expect("release unreferenced checkpoint");
    }
}
