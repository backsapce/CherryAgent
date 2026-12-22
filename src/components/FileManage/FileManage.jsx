import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useI18n } from '../../i18n/context';
import { loadFiles, saveFile, createFile, createDirectory, deleteFile as deleteLocalFile, moveFile as moveLocalFile, getFileBlob } from '../../vfs/opfs';
import { listFiles, createFile as createRemoteFile, deleteFile as deleteRemoteFile, moveFile as moveRemoteFile, uploadFile as uploadRemoteFile, downloadFile as downloadRemoteFile } from '../../models/agent';
import config from '../../config/config';
import {
  filterHiddenFileEntries,
  normalizeShowHiddenFiles,
  SHOW_HIDDEN_FILES_CONFIG_PATH,
} from '../../config/fileVisibility';
import { subscribeCloudFiles } from '../../sync/sessionCloud.js';
import { suspendAutoSync, waitForSyncIdle } from '../../sync/syncManager';
import { enqueueStorageOperation } from '../Settings/storageOperationQueue';
import { downloadBlobFile } from '../../utils/misc.js';
import { ChevronRight, ChevronDown, Folder, File, FilePlus, FolderPlus, Refresh, X, Upload, Cloud, HardDrive, Trash, Download, Eye, FileEdit, Spinner, MultiSelect } from '../Icons/Icons';
import FileEditor from './FileEditor';
import ImagePreview from '../ImagePreview/ImagePreview';
import { usePreviewHistory } from '../ImagePreview/previewHistory';
import { directoryImageNames, isImageFile } from './imagePreviewUtils';
import { isCurrentAgentWorkspace, isOrphanedAgentWorkspace, joinFileManagerPath, normalizeFileManagerPath } from './pathUtils';
import { getDefaultFileSource } from './fileSource';
import { createUploadBatch, readDroppedUploadBatch, uploadBatchToDestination } from './uploadUtils';
import { FILE_MANAGER_DRAG_TYPE, readFileManagerDragItem } from './fileDrag';
import './FileManage.css';

// Breakpoint for mobile/tablet
const MOBILE_BREAKPOINT = 768;

const ROOT_ID = 'root';

function getTreeItemPath(parentDir, name) {
  return joinFileManagerPath(parentDir, name);
}

function getTreeItemKey(type, parentDir, name) {
  return `${type}:${getTreeItemPath(parentDir, name)}`;
}

const FileManage = ({ show, onClose, refreshTrigger, width, onWidthChange, sandboxUrl, agents, activeAgentId }) => {
  const { t } = useI18n();
  const [fileSource, setFileSource] = useState(() => getDefaultFileSource(agents, activeAgentId) || 'local');
  // Once the user picks a source manually, stop re-applying the agent default.
  const sourcePickedManuallyRef = useRef(false);
  const [isMobile, setIsMobile] = useState(false);
  const [showHiddenFiles, setShowHiddenFiles] = useState(
    () => normalizeShowHiddenFiles(config.get(SHOW_HIDDEN_FILES_CONFIG_PATH))
  );
  const panelRef = useRef(null);
  const revealedWorkspaceAgentRef = useRef(null);

  useEffect(() => config.subscribe((nextConfig) => {
    setShowHiddenFiles(normalizeShowHiddenFiles(nextConfig.general?.showHiddenFiles));
  }), []);

  // Check screen size
  useEffect(() => {
    const checkScreen = () => {
      setIsMobile(window.innerWidth <= MOBILE_BREAKPOINT);
    };
    checkScreen();
    window.addEventListener('resize', checkScreen);
    return () => window.removeEventListener('resize', checkScreen);
  }, []);
  const [fileTree, setFileTree] = useState(null);
  const [expandedDirs, setExpandedDirs] = useState(new Set());
  const expandedDirsRef = useRef(new Set());
  const [uploading, setUploading] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingDirs, setLoadingDirs] = useState(new Set());
  const [isResizing, setIsResizing] = useState(false);
  const [error, setError] = useState(null);
  const [selectedPath, setSelectedPath] = useState(null);
  const [selectedItemKey, setSelectedItemKey] = useState(null);
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [multiSelectedItems, setMultiSelectedItems] = useState(new Map());
  const [deletingSelected, setDeletingSelected] = useState(false);
  const [movingItem, setMovingItem] = useState(false);
  const [draggedItem, setDraggedItem] = useState(null);
  const [dropTargetPath, setDropTargetPath] = useState(null);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const dropZoneRef = useRef(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingFile, setEditingFile] = useState(null);
  const [previewingImage, setPreviewingImage] = useState(null);
  const [aiInfoVisible, setAiInfoVisible] = useState(false);
  const agentIds = useMemo(() => (
    Array.isArray(agents) ? new Set(agents.map((agent) => agent.id)) : null
  ), [agents]);

  // Keep the default source aligned with the active agent's sandbox runtime
  // (the agent list may also load after the panel opens) until the user has
  // explicitly picked a source.
  useEffect(() => {
    if (sourcePickedManuallyRef.current) return;
    const defaultSource = getDefaultFileSource(agents, activeAgentId);
    if (defaultSource) setFileSource(defaultSource);
  }, [agents, activeAgentId]);

  const selectFileSource = useCallback((source) => {
    sourcePickedManuallyRef.current = true;
    setFileSource(source);
  }, []);

  // Adapter: local vs remote file operations, eliminates branching in every handler
  const fileOps = useMemo(() => {
    return fileSource === 'local' ? {
      list: async () => filterHiddenFileEntries(await loadFiles(), showHiddenFiles),
      createFile: (name, path) => createFile(name, path),
      createDir: (name, path) => createDirectory(name, path),
      delete: (name, path, isDir) => deleteLocalFile(name, path || null, isDir),
      move: (item, targetPath) => moveLocalFile(item.path, targetPath, item.type === 'directory'),
      download: (name, path) => getFileBlob(name, path || null),
      upload: (name, blob, path) => saveFile(name, blob, path || null),
    } : {
      list: async () => filterHiddenFileEntries(
        await listFiles('', sandboxUrl, { includeHidden: showHiddenFiles }),
        showHiddenFiles
      ),
      createFile: (name, path) => createRemoteFile(joinFileManagerPath(path, name), '', false, sandboxUrl),
      createDir: (name, path) => createRemoteFile(joinFileManagerPath(path, name), '', true, sandboxUrl),
      delete: (name, path) => {
        const fullPath = joinFileManagerPath(path, name);
        return deleteRemoteFile(fullPath, sandboxUrl);
      },
      move: (item, targetPath) => {
        const fullTargetPath = joinFileManagerPath(targetPath, item.name);
        return moveRemoteFile(item.path, fullTargetPath, sandboxUrl);
      },
      download: (name, path) => {
        const fullPath = joinFileManagerPath(path, name);
        return downloadRemoteFile(fullPath, sandboxUrl);
      },
      upload: (name, file, path) => {
        const fullPath = joinFileManagerPath(path, name);
        return uploadRemoteFile(fullPath, file, sandboxUrl);
      },
    };
  }, [fileSource, sandboxUrl, showHiddenFiles]);

  const listDirectoryChildren = useCallback(async (path) => {
    const dirPath = normalizeFileManagerPath(path);
    let children = fileSource === 'local'
      ? await loadFiles(dirPath)
      : await listFiles(dirPath, sandboxUrl, { includeHidden: showHiddenFiles });
    if (!Array.isArray(children) && children?.children) children = children.children;
    return Array.isArray(children)
      ? filterHiddenFileEntries(children, showHiddenFiles)
      : [];
  }, [fileSource, sandboxUrl, showHiddenFiles]);

  const hydrateExpandedDirs = useCallback(async (rootDir, expandedIds) => {
    const existingDirIds = new Set([ROOT_ID]);

    const hydrateNode = async (node, parentDir = '') => {
      if (node.type !== 'directory') return node;

      existingDirIds.add(node.id);
      const dirPath = node.id === ROOT_ID
        ? ''
        : joinFileManagerPath(parentDir, node.name);
      let children = Array.isArray(node.children) ? node.children : [];

      if (node.id !== ROOT_ID && expandedIds.has(node.id)) {
        try {
          children = await listDirectoryChildren(dirPath);
        } catch (err) {
          console.warn(`Failed to refresh directory ${dirPath}:`, err);
        }
      }

      const hydratedChildren = [];
      for (const child of children) {
        hydratedChildren.push(await hydrateNode(child, dirPath));
      }
      return { ...node, children: hydratedChildren };
    };

    const tree = await hydrateNode({ ...rootDir, expanded: true });
    const nextExpanded = new Set([ROOT_ID]);
    for (const id of expandedIds) {
      if (existingDirIds.has(id)) nextExpanded.add(id);
    }
    return { tree, expanded: nextExpanded };
  }, [listDirectoryChildren]);

  // Reload tree after any mutation. Requests carry a token: a slow listing
  // that finishes after a newer refresh (source switch, refreshTrigger bump)
  // must not overwrite the newer tree.
  const refreshTokenRef = useRef(0);
  const refreshTree = useCallback(async () => {
    const requestToken = ++refreshTokenRef.current;
    setLoading(true);
    setError(null);
    try {
      const rootDir = await fileOps.list();
      if (requestToken !== refreshTokenRef.current) return;
      const expandedIds = new Set(expandedDirsRef.current);
      expandedIds.add(ROOT_ID);
      if (fileSource !== 'local') {
        revealedWorkspaceAgentRef.current = null;
      } else if (activeAgentId && revealedWorkspaceAgentRef.current !== activeAgentId) {
        const workspaceNode = rootDir.children?.find(
          (node) => node.type === 'directory' && node.name === 'workspace'
        );
        if (workspaceNode) {
          expandedIds.add(workspaceNode.id);
          revealedWorkspaceAgentRef.current = activeAgentId;
        }
      }
      const { tree, expanded } = await hydrateExpandedDirs(rootDir, expandedIds);
      if (requestToken !== refreshTokenRef.current) return;
      setFileTree(tree);
      setExpandedDirs(expanded);
      expandedDirsRef.current = expanded;
    } catch (_err) {
      if (requestToken !== refreshTokenRef.current) return;
      setError(fileSource === 'local' ? t('filemanage.loadLocalError') : t('filemanage.loadRemoteError'));
      setFileTree({ id: 'root', name: '/', type: 'directory', expanded: true, children: [] });
      const expanded = new Set([ROOT_ID]);
      setExpandedDirs(expanded);
      expandedDirsRef.current = expanded;
    } finally {
      if (requestToken === refreshTokenRef.current) setLoading(false);
    }
  }, [activeAgentId, fileOps, fileSource, hydrateExpandedDirs, t]);

  useEffect(() => {
    if (show && fileSource === 'local') return subscribeCloudFiles(refreshTree);
  }, [show, fileSource, refreshTree]);

  // Initial load when shown or source/trigger changes
  useEffect(() => {
    if (show) refreshTree();
  }, [show, refreshTrigger, fileSource, activeAgentId, showHiddenFiles]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep ref in sync with state
  useEffect(() => { expandedDirsRef.current = expandedDirs; }, [expandedDirs]);

  useEffect(() => {
    setSelectedPath(null);
    setSelectedItemKey(null);
    setMultiSelectedItems(new Map());
    setDraggedItem(null);
    setDropTargetPath(null);
  }, [fileSource, showHiddenFiles]);

  // Upload files/directories while preserving every path relative to the
  // selected folder or drop target.
  const handleUploadBatch = useCallback(async (batch, targetPath) => {
    if (!batch || (batch.files.length === 0 && batch.directories.length === 0)) return;
    setUploading(true);
    let successCount = 0;
    let failCount = 0;
    // A sync hashes OPFS files into in-memory ArrayBuffers. Writing a browser
    // File at the same time can keep both copies alive and has caused the tab
    // process to be killed before JavaScript can report an exception. Local
    // uploads therefore wait outside the active sync window. Remote sandbox
    // uploads use separate storage and do not need this barrier.
    const resumeAutoSync = fileSource === 'local' ? suspendAutoSync() : null;

    try {
      const performUploads = async () => {
        if (fileSource === 'local') await waitForSyncIdle();
        const result = await uploadBatchToDestination(batch, targetPath, fileOps, (kind, path, err) => {
          console.warn(`Failed to upload ${kind} ${path}:`, err);
        });
        successCount = result.successCount;
        failCount = result.failCount;
        await refreshTree();
      };
      // Join the same queue used by manual sync/import/reset. Besides waiting
      // for an already-running sync, this prevents a newly clicked manual sync
      // from starting halfway through a local upload batch.
      if (fileSource === 'local') await enqueueStorageOperation(performUploads);
      else await performUploads();

      if (failCount === 0) alert(t('filemanage.uploadSuccess').replace('{count}', successCount));
      else if (successCount > 0) alert(t('filemanage.uploadPartialSuccess').replace('{success}', successCount).replace('{fail}', failCount));
      else alert(fileSource === 'local' ? t('filemanage.uploadLocalError') : t('filemanage.uploadRemoteError'));
    } catch {
      alert(fileSource === 'local' ? t('filemanage.uploadLocalError') : t('filemanage.uploadRemoteError'));
    } finally {
      resumeAutoSync?.();
      setUploading(false);
    }
  }, [fileOps, refreshTree, fileSource, t]);

  const handleFileInputChange = useCallback(async (e) => {
    await handleUploadBatch(createUploadBatch(e.target.files), selectedPath);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [handleUploadBatch, selectedPath]);

  const handleFolderInputChange = useCallback(async (e) => {
    await handleUploadBatch(createUploadBatch(e.target.files), selectedPath);
    if (folderInputRef.current) folderInputRef.current.value = '';
  }, [handleUploadBatch, selectedPath]);

  const handleDroppedUpload = useCallback(async (dataTransfer, targetPath) => {
    try {
      const batch = await readDroppedUploadBatch(dataTransfer);
      await handleUploadBatch(batch, targetPath);
    } catch (err) {
      console.warn('Failed to read dropped files or folders:', err);
      alert(fileSource === 'local' ? t('filemanage.uploadLocalError') : t('filemanage.uploadRemoteError'));
    }
  }, [fileSource, handleUploadBatch, t]);

  // Drag and drop
  useEffect(() => {
    const dropZone = dropZoneRef.current;
    if (!dropZone || !show) return;
    const isTreeDrag = (e) => Array.from(e.dataTransfer?.types || []).includes(FILE_MANAGER_DRAG_TYPE);
    const handleDragOver = (e) => {
      if (isTreeDrag(e)) return;
      e.preventDefault();
      dropZone.classList.add('drag-over');
    };
    const handleDragLeave = (e) => {
      if (isTreeDrag(e)) return;
      e.preventDefault();
      dropZone.classList.remove('drag-over');
    };
    const handleDrop = async (e) => {
      if (isTreeDrag(e)) return;
      e.preventDefault();
      dropZone.classList.remove('drag-over');
      await handleDroppedUpload(e.dataTransfer);
    };
    dropZone.addEventListener('dragover', handleDragOver);
    dropZone.addEventListener('dragleave', handleDragLeave);
    dropZone.addEventListener('drop', handleDrop);
    return () => {
      dropZone.removeEventListener('dragover', handleDragOver);
      dropZone.removeEventListener('dragleave', handleDragLeave);
      dropZone.removeEventListener('drop', handleDrop);
    };
  }, [show, handleDroppedUpload]);

  // Resize handlers
  const handleMouseDown = useCallback((e) => { e.preventDefault(); setIsResizing(true); }, []);
  const handleMouseMove = useCallback((e) => {
    if (!isResizing) return;
    const newWidth = window.innerWidth - e.clientX;
    if (newWidth >= 200 && newWidth <= 600) onWidthChange?.(newWidth);
  }, [isResizing, onWidthChange]);
  const handleMouseUp = useCallback(() => setIsResizing(false), []);

  // Only carry the mousemove cost while a resize drag is active.
  useEffect(() => {
    if (!isResizing) return;
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    return () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };
  }, [isResizing, handleMouseMove, handleMouseUp]);

  // Toggle directory expansion
  const toggleDirectory = useCallback(async (dirId, dirName, parentDir = '') => {
    const isCurrentlyExpanded = expandedDirsRef.current.has(dirId);
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (isCurrentlyExpanded) next.delete(dirId);
      else next.add(dirId);
      expandedDirsRef.current = new Set(next);
      return next;
    });

    if (!isCurrentlyExpanded) {
      setLoadingDirs((prev) => new Set(prev).add(dirId));
      const requestToken = refreshTokenRef.current;
      const path = joinFileManagerPath(parentDir, dirName);
      try {
        const children = await listDirectoryChildren(path);
        // A full refresh replaced the tree while this directory loaded; its
        // (older) children would clobber the fresh state.
        if (requestToken !== refreshTokenRef.current) return;
        setFileTree((prevTree) => {
          const updateNode = (node) => {
            if (node.id === dirId) return { ...node, children };
            if (node.children) return { ...node, children: node.children.map(updateNode) };
            return node;
          };
          return updateNode(prevTree);
        });
      } catch (err) {
        console.warn(`Failed to load directory ${dirName}:`, err);
      } finally {
        setLoadingDirs((prev) => {
          const next = new Set(prev);
          next.delete(dirId);
          return next;
        });
      }
    }
  }, [listDirectoryChildren]);

  // New file / dir — unified via adapter
  const handleNewFile = useCallback(async () => {
    const fileName = prompt(t('filemanage.newFileNamePrompt'), 'untitled.txt');
    if (!fileName) return;
    try { await fileOps.createFile(fileName, selectedPath); } catch { alert(t('filemanage.createFileError')); return; }
    await refreshTree();
  }, [t, fileOps, refreshTree, selectedPath]);

  const handleNewDir = useCallback(async () => {
    const dirName = prompt(t('filemanage.newDirNamePrompt'), 'new-folder');
    if (!dirName) return;
    try { await fileOps.createDir(dirName, selectedPath); } catch { alert(t('filemanage.createDirError')); return; }
    await refreshTree();
  }, [t, fileOps, refreshTree, selectedPath]);

  // Delete — unified via adapter
  const handleDeleteFile = useCallback(async (fileName, filePath, isDirectory) => {
    const confirmMsg = isDirectory
      ? t('filemanage.confirmDeleteDir').replace('{name}', fileName)
      : t('filemanage.confirmDeleteFile').replace('{name}', fileName);
    if (!window.confirm(confirmMsg)) return;
    try { await fileOps.delete(fileName, filePath, isDirectory); } catch { alert(t('filemanage.deleteFileError')); return; }
    await refreshTree();
  }, [t, fileOps, refreshTree]);

  // Download — unified via adapter
  const handleDownloadFile = useCallback(async (fileName, filePath) => {
    try {
      const blob = await fileOps.download(fileName, filePath);
      downloadBlobFile(fileName, blob);
    } catch { alert(t('filemanage.downloadFileError')); }
  }, [t, fileOps]);

  const handleEditFile = useCallback((fileName, filePath) => {
    setEditingFile({ fileName, filePath });
    setEditorOpen(true);
  }, []);

  const handleEditorClose = useCallback(() => { setEditorOpen(false); setEditingFile(null); }, []);
  const handleEditorSave = useCallback(() => refreshTree(), [refreshTree]);
  const handlePreviewImage = useCallback((fileName, filePath, directoryEntries) => {
    const imageNames = directoryImageNames(directoryEntries);
    const images = imageNames.includes(fileName) ? imageNames : [fileName];
    setPreviewingImage({ fileName, filePath, images, index: images.indexOf(fileName) });
  }, []);
  const handlePreviewClose = useCallback(() => {
    setPreviewingImage(null);
    setAiInfoVisible(false);
  }, []);
  usePreviewHistory(Boolean(show && previewingImage), handlePreviewClose);
  const handlePreviewNavigate = useCallback((offset) => {
    setPreviewingImage((current) => {
      if (!current) return null;
      const nextIndex = current.index + offset;
      if (nextIndex < 0 || nextIndex >= current.images.length) return current;
      return { ...current, fileName: current.images[nextIndex], index: nextIndex };
    });
  }, []);

  const canDropItemOnDirectory = useCallback((item, targetPath) => {
    const targetDir = normalizeFileManagerPath(targetPath);
    if (!item || item.cloudOnly || item.source !== fileSource || !item.path) return false;

    const sourcePath = normalizeFileManagerPath(item.path);
    const sourceParent = normalizeFileManagerPath(item.parentDir);
    if (!sourcePath || sourceParent === targetDir) return false;

    if (item.type === 'directory' && (sourcePath === targetDir || targetDir.startsWith(`${sourcePath}/`))) {
      return false;
    }

    return true;
  }, [fileSource]);

  const handleTreeDragStart = useCallback((e, item) => {
    if (multiSelectMode || movingItem || item.cloudOnly || !item.path) {
      e.preventDefault();
      return;
    }

    e.stopPropagation();
    const dragItem = {
      ...item,
      source: fileSource,
      ...(fileSource === 'remote' && sandboxUrl ? { sandboxUrl } : {}),
    };
    e.dataTransfer.effectAllowed = item.type === 'file' ? 'copyMove' : 'move';
    e.dataTransfer.setData(FILE_MANAGER_DRAG_TYPE, JSON.stringify(dragItem));
    e.dataTransfer.setData('text/plain', dragItem.path);
    setDraggedItem(dragItem);
  }, [fileSource, movingItem, multiSelectMode, sandboxUrl]);

  const handleTreeDragEnd = useCallback(() => {
    setDraggedItem(null);
    setDropTargetPath(null);
  }, []);

  const handleDirectoryDragOver = useCallback((e, targetPath) => {
    if (movingItem) return;

    const targetDir = normalizeFileManagerPath(targetPath);
    const types = Array.from(e.dataTransfer?.types || []);

    if (types.includes(FILE_MANAGER_DRAG_TYPE)) {
      if (canDropItemOnDirectory(draggedItem, targetDir)) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setDropTargetPath(targetDir);
      } else {
        e.dataTransfer.dropEffect = 'none';
        setDropTargetPath(null);
      }
      return;
    }

    if (types.includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      dropZoneRef.current?.classList.remove('drag-over');
      setDropTargetPath(targetDir);
    }
  }, [canDropItemOnDirectory, draggedItem, movingItem]);

  const handleDirectoryDragLeave = useCallback((e, targetPath) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    const targetDir = normalizeFileManagerPath(targetPath);
    setDropTargetPath((current) => current === targetDir ? null : current);
  }, []);

  const handleDirectoryDrop = useCallback(async (e, targetPath) => {
    const targetDir = normalizeFileManagerPath(targetPath);
    const transferItem = readFileManagerDragItem(e.dataTransfer) || draggedItem;
    dropZoneRef.current?.classList.remove('drag-over');

    if (transferItem) {
      e.preventDefault();
      e.stopPropagation();

      if (!canDropItemOnDirectory(transferItem, targetDir)) {
        setDraggedItem(null);
        setDropTargetPath(null);
        return;
      }

      setMovingItem(true);
      try {
        await fileOps.move(transferItem, targetDir);
        setSelectedPath(null);
        setSelectedItemKey(null);
        setMultiSelectedItems(new Map());
        await refreshTree();
      } catch (err) {
        console.warn(`Failed to move ${transferItem.path}:`, err);
        alert(t('filemanage.moveFileError'));
      } finally {
        setMovingItem(false);
        setDraggedItem(null);
        setDropTargetPath(null);
      }
      return;
    }

    if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
      e.preventDefault();
      e.stopPropagation();
      setDropTargetPath(null);
      await handleDroppedUpload(e.dataTransfer, targetDir);
    }
  }, [canDropItemOnDirectory, draggedItem, fileOps, handleDroppedUpload, refreshTree, t]);

  const handleSelectItem = useCallback((path, name, type) => {
    const normalized = getTreeItemPath(path, name);
    if (type === 'directory' && !normalized && name === '/') {
      setSelectedPath(null);
      setSelectedItemKey(null);
      return;
    }

    if (type === 'directory') {
      setSelectedPath(normalized || null);
    } else {
      setSelectedPath(null);
    }
    setSelectedItemKey(`${type}:${normalized}`);
  }, []);

  const handleToggleMultiSelectMode = useCallback(() => {
    setMultiSelectMode((enabled) => !enabled);
    setMultiSelectedItems(new Map());
    setSelectedPath(null);
    setSelectedItemKey(null);
  }, []);

  const toggleMultiSelectedItem = useCallback((item) => {
    if (!item.path) return;
    setMultiSelectedItems((prev) => {
      const next = new Map(prev);
      if (next.has(item.key)) next.delete(item.key);
      else next.set(item.key, item);
      return next;
    });
  }, []);

  const handleDeleteSelected = useCallback(async () => {
    const items = Array.from(multiSelectedItems.values());
    if (items.length === 0) return;

    const confirmMsg = t('filemanage.confirmDeleteSelected').replace('{count}', items.length);
    if (!window.confirm(confirmMsg)) return;

    setDeletingSelected(true);
    let failCount = 0;
    const itemsDeepestFirst = [...items].sort((a, b) => b.path.split('/').length - a.path.split('/').length);

    try {
      for (const item of itemsDeepestFirst) {
        try {
          await fileOps.delete(item.name, item.parentDir, item.type === 'directory');
        } catch (err) {
          console.warn(`Failed to delete ${item.path}:`, err);
          failCount++;
        }
      }

      setMultiSelectedItems(new Map());
      setSelectedPath(null);
      setSelectedItemKey(null);
      await refreshTree();

      if (failCount > 0) {
        alert(t('filemanage.deleteSelectedPartialError').replace('{count}', failCount));
      }
    } finally {
      setDeletingSelected(false);
    }
  }, [fileOps, multiSelectedItems, refreshTree, t]);

  const formatFileSize = (bytes) => {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const renderTreeNode = (node, depth = 0, parentDir = '', siblingNodes = []) => {
    const cloudOnly = fileSource === 'local' && node.cloudOnly === true;
    const cloudHint = cloudOnly ? t(node.type === 'directory' ? 'filemanage.cloudFolder' : 'filemanage.cloudOnly') : undefined;
    const cloudBadge = cloudOnly && (
      <span className="tree-cloud-badge" role="img" aria-label={cloudHint}>
        <Cloud width={16} height={16} />
      </span>
    );
    if (node.type === 'directory') {
      const isExpanded = expandedDirs.has(node.id);
      const nodeParentDir = normalizeFileManagerPath(parentDir || node.parentDir || '');
      const dirPath = node.id === ROOT_ID ? '' : joinFileManagerPath(nodeParentDir, node.name);
      const itemKey = getTreeItemKey('directory', nodeParentDir, node.name);
      const isSelected = selectedItemKey === itemKey;
      const isMultiSelectable = multiSelectMode && node.id !== ROOT_ID;
      const isMultiSelected = isMultiSelectable && multiSelectedItems.has(itemKey);
      const isDropTarget = dropTargetPath === dirPath;
      const isDragging = draggedItem?.key === itemKey;
      const isCurrentWorkspace = fileSource === 'local'
        && isCurrentAgentWorkspace(nodeParentDir, node.name, activeAgentId);
      const isOrphanedWorkspace = fileSource === 'local'
        && !isCurrentWorkspace
        && isOrphanedAgentWorkspace(nodeParentDir, node.name, agentIds);
      const selectableItem = {
        key: itemKey,
        cloudOnly,
        name: node.name,
        parentDir: nodeParentDir,
        path: dirPath,
        type: 'directory',
      };

      return (
        <div key={node.id} className={`tree-node directory-node ${isSelected ? 'selected' : ''} ${isMultiSelectable ? 'multi-selectable' : ''} ${isMultiSelected ? 'multi-selected' : ''} ${isDropTarget ? 'drop-target' : ''} ${isDragging ? 'dragging' : ''} ${isOrphanedWorkspace ? 'orphaned-agent-workspace' : ''} ${isCurrentWorkspace ? 'current-agent-workspace' : ''}`} style={{ paddingLeft: depth * 8 }}>
          <div
            className="tree-item"
            aria-current={isCurrentWorkspace ? 'location' : undefined}
            title={cloudHint}
            draggable={!cloudOnly && !multiSelectMode && !movingItem && node.id !== ROOT_ID}
            onDragStart={(e) => handleTreeDragStart(e, selectableItem)}
            onDragEnd={handleTreeDragEnd}
            onDragOver={(e) => handleDirectoryDragOver(e, dirPath)}
            onDragLeave={(e) => handleDirectoryDragLeave(e, dirPath)}
            onDrop={(e) => handleDirectoryDrop(e, dirPath)}
            onClick={(e) => {
              e.stopPropagation();
              if (isMultiSelectable) {
                toggleMultiSelectedItem(selectableItem);
                return;
              }
              handleSelectItem(nodeParentDir, node.name, 'directory');
              toggleDirectory(node.id, node.name, nodeParentDir);
            }}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); handleSelectItem(nodeParentDir, node.name, 'directory'); }}
          >
            <button
              className="tree-chevron-btn"
              onClick={(e) => {
                e.stopPropagation();
                toggleDirectory(node.id, node.name, nodeParentDir);
              }}
              title={isExpanded ? t('filemanage.collapse') : t('filemanage.expand')}
            >
              {isExpanded ? <ChevronDown className="tree-chevron" width={12} height={12} /> : <ChevronRight className="tree-chevron" width={12} height={12} />}
            </button>
            <Folder className="tree-icon folder-icon" width={18} height={18} />
            {loadingDirs.has(node.id) && <Spinner className="tree-icon tree-spinner" width={18} height={18} />}
            {cloudBadge}
            <span className="tree-label">{node.name}</span>
            {isExpanded && node.children?.length > 0 && <span className="tree-count">({node.children.length})</span>}
            {isCurrentWorkspace && <span className="tree-current-workspace-badge">{t('filemanage.currentWorkspace')}</span>}
            {(isSelected || isMultiSelected) && <span className="tree-selected-badge">✓</span>}
            {node.id !== 'root' && (
              <div className={`file-actions ${multiSelectMode ? 'multi-hidden' : ''}`} aria-hidden={multiSelectMode}>
                <button className="file-action-btn delete-btn" onClick={(e) => { e.stopPropagation(); handleDeleteFile(node.name, nodeParentDir, true); }} title={t('filemanage.delete')}><Trash width={16} height={16} /></button>
              </div>
            )}
          </div>
          {isExpanded && Array.isArray(node.children) && node.children.length > 0 && (
            <div className="tree-children">
              {node.children.map((child) => renderTreeNode(child, depth + 1, dirPath, node.children))}
            </div>
          )}
        </div>
      );
    } else {
      const nodeParentDir = normalizeFileManagerPath(parentDir || node.parentDir || '');
      const filePath = joinFileManagerPath(nodeParentDir, node.name);
      const itemKey = getTreeItemKey('file', nodeParentDir, node.name);
      const isSelected = selectedItemKey === itemKey;
      const isMultiSelected = multiSelectMode && multiSelectedItems.has(itemKey);
      const isDragging = draggedItem?.key === itemKey;
      const isImage = isImageFile(node.name);
      const selectableItem = {
        key: itemKey,
        cloudOnly,
        name: node.name,
        parentDir: nodeParentDir,
        path: filePath,
        type: 'file',
      };
      return (
        <div key={node.id} className={`tree-node file-node ${isSelected ? 'selected' : ''} ${multiSelectMode ? 'multi-selectable' : ''} ${isMultiSelected ? 'multi-selected' : ''} ${isDragging ? 'dragging' : ''}`} style={{ paddingLeft: depth * 8 }}>
          <div
            className="tree-item file-item"
            title={cloudHint}
            draggable={!cloudOnly && !multiSelectMode && !movingItem}
            onDragStart={(e) => handleTreeDragStart(e, selectableItem)}
            onDragEnd={handleTreeDragEnd}
            onClick={(e) => {
              e.stopPropagation();
              if (multiSelectMode) {
                toggleMultiSelectedItem(selectableItem);
                return;
              }
              handleSelectItem(nodeParentDir, node.name, 'file');
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (!multiSelectMode) {
                if (isImage) handlePreviewImage(node.name, nodeParentDir, siblingNodes);
                else handleEditFile(node.name, nodeParentDir);
              }
            }}
            onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); handleSelectItem(nodeParentDir, node.name, 'file'); }}
          >
            <span className="tree-icon-spacer" />
            <File className="tree-icon file-icon" width={18} height={18} />
            {cloudBadge}
            <span className="tree-label">{node.name}</span>
            {node.size && <span className="tree-size">{formatFileSize(node.size)}</span>}
            {(isSelected || isMultiSelected) && <span className="tree-selected-badge">✓</span>}
            <div className={`file-actions ${multiSelectMode ? 'multi-hidden' : ''}`} aria-hidden={multiSelectMode}>
              {isImage && <button className="file-action-btn" onClick={(e) => { e.stopPropagation(); handlePreviewImage(node.name, nodeParentDir, siblingNodes); }} title={t('filemanage.preview')}><Eye width={16} height={16} /></button>}
              <button className="file-action-btn" onClick={(e) => { e.stopPropagation(); handleEditFile(node.name, nodeParentDir); }} title={t('filemanage.edit')}><FileEdit width={16} height={16} /></button>
              <button className="file-action-btn" onClick={(e) => { e.stopPropagation(); handleDownloadFile(node.name, nodeParentDir); }} title={t('filemanage.download')}><Download width={16} height={16} /></button>
              <button className="file-action-btn delete-btn" onClick={(e) => { e.stopPropagation(); handleDeleteFile(node.name, nodeParentDir, false); }} title={t('filemanage.delete')}><Trash width={16} height={16} /></button>
            </div>
          </div>
        </div>
      );
    }
  };

  if (!show) return null;

  return (
    <>
      {/* Backdrop for mobile */}
      {isMobile && (
        <div className="filemanage-backdrop show" onClick={onClose} />
      )}
      <div ref={panelRef} className={`filemanage-panel ${show ? 'show' : ''} ${multiSelectMode ? 'multi-select-mode' : ''} ${movingItem ? 'moving' : ''}`} style={{ '--panel-width': `${width}px` }}>
      <div className="filemanage-header">
        <div className="filemanage-header-left">
          <div className="filemanage-source-selector">
            <button className={`source-btn ${fileSource === 'local' ? 'active' : ''}`} onClick={() => selectFileSource('local')} title={t('filemanage.localFiles')}><HardDrive width={16} height={16} /></button>
            <button className={`source-btn ${fileSource === 'remote' ? 'active' : ''}`} onClick={() => selectFileSource('remote')} title={t('filemanage.remoteFiles')}><Cloud width={16} height={16} /></button>
          </div>
        </div>
        <div className="filemanage-header-buttons">
          <button className="filemanage-header-btn" onClick={handleNewFile} title={t('filemanage.newFile')}><FilePlus width={18} height={18} /></button>
          <button className="filemanage-header-btn" onClick={handleNewDir} title={t('filemanage.newDir')}><FolderPlus width={18} height={18} /></button>
          <button className={`filemanage-header-btn ${multiSelectMode ? 'active' : ''}`} onClick={handleToggleMultiSelectMode} title={t('filemanage.multiSelect')}><MultiSelect width={18} height={18} /></button>
          <button className="filemanage-header-btn" onClick={refreshTree} title={t('filemanage.refresh')}><Refresh width={18} height={18} /></button>
          <button className="filemanage-close-btn" onClick={onClose}><X width={18} height={18} /></button>
        </div>
      </div>

      <div className="filemanage-content" ref={dropZoneRef}>
        <div className="filemanage-tree">
          {loading ? (
            <div className="filemanage-empty"><Folder width={48} height={48} /><p>{t('filemanage.loading')}</p></div>
          ) : error ? (
            <div className="filemanage-empty"><Folder width={48} height={48} /><p className="filemanage-error">{error}</p></div>
          ) : fileTree?.children?.length === 0 ? (
            <div className="filemanage-empty"><Folder width={48} height={48} /><p>{fileSource === 'local' ? t('filemanage.empty') : t('filemanage.remoteEmpty')}</p></div>
          ) : (
            fileTree && renderTreeNode(fileTree)
          )}
        </div>

        <div className="filemanage-upload-zone">
          <input ref={fileInputRef} type="file" multiple style={{ display: 'none' }} onChange={handleFileInputChange} />
          <input
            ref={folderInputRef}
            type="file"
            multiple
            webkitdirectory=""
            directory=""
            style={{ display: 'none' }}
            onChange={handleFolderInputChange}
          />
          {multiSelectMode && (
            <div className="filemanage-batch-actions">
              <button
                className="filemanage-batch-delete-btn"
                onClick={handleDeleteSelected}
                disabled={multiSelectedItems.size === 0 || deletingSelected}
                title={t('filemanage.deleteSelected')}
              >
                <Trash width={18} height={18} />
                {deletingSelected ? t('filemanage.deleting') : t('filemanage.delete')}
              </button>
            </div>
          )}
          <div className="filemanage-upload-actions">
            <button className="filemanage-upload-btn" onClick={() => fileInputRef.current?.click()} disabled={uploading || movingItem}>
              <Upload width={20} height={20} />
              {uploading ? t('filemanage.uploading') : movingItem ? t('filemanage.moving') : t('filemanage.upload')}
            </button>
            <button className="filemanage-upload-btn folder-upload-btn" onClick={() => folderInputRef.current?.click()} disabled={uploading || movingItem}>
              <Folder width={20} height={20} />
              {t('filemanage.uploadFolder')}
            </button>
          </div>
          <span className="filemanage-drop-hint">{t('filemanage.dropHint')}</span>
        </div>
      </div>

      {!isMobile && (
        <div className={`filemanage-resize-handle ${isResizing ? 'resizing' : ''}`} onMouseDown={handleMouseDown} />
      )}
      <FileEditor show={editorOpen} onClose={handleEditorClose} fileName={editingFile?.fileName} filePath={editingFile?.filePath} fileSource={fileSource} sandboxUrl={sandboxUrl} onSave={handleEditorSave} />
    </div>
      {previewingImage && (
        <ImagePreview
          key={`${fileSource}:${previewingImage.filePath || ''}/${previewingImage.fileName}`}
          fileName={previewingImage.fileName}
          filePath={previewingImage.filePath}
          loadBlob={fileOps.download}
          position={previewingImage.index + 1}
          total={previewingImage.images.length}
          hasPrevious={previewingImage.index > 0}
          hasNext={previewingImage.index < previewingImage.images.length - 1}
          onPrevious={() => handlePreviewNavigate(-1)}
          onNext={() => handlePreviewNavigate(1)}
          onClose={handlePreviewClose}
          showAiInfo={aiInfoVisible}
          onAiInfoVisibilityChange={setAiInfoVisible}
        />
      )}
    </>
  );
};

export default FileManage;
