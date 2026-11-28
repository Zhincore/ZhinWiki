import { Button } from '@nibleaf/design-system/components/ui/button';
import { useConfirm } from '@nibleaf/design-system/components/ui/confirm';
import { ScrollArea } from '@nibleaf/design-system/components/ui/scroll-area';
import { SegmentedControl, SegmentedControlItem } from '@nibleaf/design-system/components/ui/segmented-control';
import { SidebarTrigger } from '@nibleaf/design-system/components/ui/sidebar';
import { Tabs, TabsList, TabsTrigger } from '@nibleaf/design-system/components/ui/tabs';
import { cn } from '@nibleaf/design-system/lib/utils';
import { useT } from '@nibleaf/i18n/react';
import { changeRequestPolicy } from '@nibleaf/shared/rbac';
import { useDebouncer } from '@tanstack/react-pacer';
import { createFileRoute, Link, useBlocker } from '@tanstack/react-router';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Eye,
  FileText,
  FolderPlus,
  Languages,
  Loader2,
  Lock,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  PenLine,
  Plus,
  Settings2,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Type as TypeIcon,
  X,
} from 'lucide-react';
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { ChangeRequestHeader, isChangeRequestEditable, useChangeRequestAccess } from '@/components/change-requests/change-request-header';
import { ChangeRequestsMenu } from '@/components/change-requests/change-requests-menu';
import { StatusActions } from '@/components/change-requests/status-actions';
import { AddLanguageDialog } from '@/components/editor/add-language-dialog';
import { AiAssist } from '@/components/editor/ai-assist';
import { CommentsPanel } from '@/components/editor/comments-panel';
import { nextHydration, type ServerSnapshot, shouldAutosave, shouldFlushDraft } from '@/components/editor/editor-draft';
import { resolveEditorLayout } from '@/components/editor/editor-layout';
import { createEditorSaveQueue, type PageDraft } from '@/components/editor/editor-save-queue';
import { LanguageSettingsDialog } from '@/components/editor/language-settings-dialog';
import { MarkdownSourceEditor } from '@/components/editor/markdown-source-editor';
import { PageSettingsDialog } from '@/components/editor/page-settings-dialog';
import { ConfigSection, type ConfigSectionId, ConfigSectionList } from '@/components/editor/site-config-panel';
import { SortablePageTree } from '@/components/editor/sortable-page-tree';
import { TiptapEditor } from '@/components/editor/tiptap-editor';
import { detectUnsupportedMdxTags } from '@/components/editor/unsupported-mdx';
import { ConfigDirtyProvider } from '@/components/project-settings/shared';
import type { Language, PageNode } from '@/hooks/api';
import {
  useChangeRequest,
  useChangeRequests,
  useComments,
  useCreatePage,
  useDeletePage,
  useGetPublicMeta,
  useLanguages,
  usePage,
  usePages,
  useProject,
  useReorderPages,
  useStartChangeRequest,
  useUpdatePage,
  useUploadAsset,
} from '@/hooks/api';
import { ApiResponseError } from '@/hooks/api/client-helpers';
import { PublishControl } from '@/layouts/project';
import { draftPreviewHref } from '@/lib/draft-preview';
import { typographyVars } from '@/lib/typography';
import { useSession } from '@/services/auth-client';

export const Route = createFileRoute('/app/projects/$projectId/editor')({
  component: EditorPage,
  // Deep links from the dashboard: `?page=<id>` opens a specific page (e.g. a
  // publish-check issue), `?publish=true` opens the publish flow directly.
  // `?cr=<n>` binds the editor to change request #n; without it main is read-only.
  validateSearch: (search) =>
    z
      .object({
        cr: z.coerce.number().int().positive().optional().catch(undefined),
        page: z.string().min(1).optional().catch(undefined),
        publish: z.preprocess((value) => (value === true || value === 'true' || value === '1' ? true : undefined), z.literal(true).optional()),
      })
      .parse(search),
});

const BACK_CLASS = 'flex items-center gap-1.5 rounded-md px-1.5 py-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground';

/** Upload refusals with their own message; anything else reads as a failed upload. */
const imageUploadErrorMessage = (error: unknown) => {
  const code = error instanceof ApiResponseError ? error.code : undefined;
  if (code === 'assets:file_too_large') return 'editor.imageUploadTooLarge';
  if (code === 'assets:quota_exceeded') return 'editor.imageUploadQuota';
  if (code === 'http:rate_limited') return 'editor.imageUploadRateLimited';
  return 'editor.imageUploadFailed';
};

function EditorPage() {
  const t = useT();
  const { projectId } = Route.useParams();
  const { cr, page: pageParam, publish: publishParam } = Route.useSearch();
  const { data: session } = useSession();
  const { data: project } = useProject(projectId);
  const { data: publicMeta } = useGetPublicMeta();
  const aiDraft = publicMeta?.ai?.draft === true;

  // Top-level editor view: writing content vs. configuring the whole site.
  const [view, setView] = useState<'content' | 'config'>('content');
  const [configSection, setConfigSection] = useState<ConfigSectionId>('branding');

  // ─── Change request: pages are edited only in one; main is read-only ─────────
  const { data: changeRequests, isFetching: changeRequestsFetching } = useChangeRequests(projectId);
  const changeRequest = cr === undefined ? undefined : changeRequests?.find((c) => c.number === cr);
  const { data: changeRequestDetail } = useChangeRequest(projectId, changeRequest?.number);
  // Outside contributors get only content editing, in their own change requests.
  const { contributor, canEdit } = useChangeRequestAccess(projectId, changeRequest);
  const notYours = Boolean(changeRequest) && !canEdit;
  const changeRequestUnavailable =
    cr !== undefined &&
    (changeRequest ? !isChangeRequestEditable(changeRequest) || notYours : changeRequests !== undefined && !changeRequestsFetching);
  const activeBranchId = changeRequest && !changeRequestUnavailable ? changeRequest.branchId : null;
  // Pages are writable only once the change request's branch is known.
  const readOnly = !activeBranchId;
  // Entering or leaving a change request starts on its content.
  const [viewCr, setViewCr] = useState(cr);
  if (viewCr !== cr) {
    setViewCr(cr);
    setView('content');
  }
  const startChangeRequest = useStartChangeRequest(projectId);

  // ─── Data: all languages + all pages of main or the change request (every language) ───
  const { data: languages } = useLanguages(projectId);
  const { data: allPages, isPending } = usePages(cr === undefined || activeBranchId ? projectId : undefined, undefined, activeBranchId ?? undefined);
  const createPage = useCreatePage(projectId, activeBranchId);
  const deletePage = useDeletePage(projectId, activeBranchId);
  const updatePage = useUpdatePage(projectId, activeBranchId);
  const uploadAsset = useUploadAsset(projectId, contributor);
  const reorderPages = useReorderPages(projectId, activeBranchId);
  const confirm = useConfirm();
  const configDirtySources = useRef(new Set<string>());
  const reportConfigDirty = useCallback((source: string, dirty: boolean) => {
    if (dirty) configDirtySources.current.add(source);
    else configDirtySources.current.delete(source);
  }, []);
  const guardConfigChanges = async () => {
    if (configDirtySources.current.size === 0) return true;
    return confirm({
      title: t('settings.chrome.scope.discardTitle'),
      description: t('settings.config.discardDescription'),
      confirmLabel: t('settings.chrome.scope.discardConfirm'),
      destructive: true,
    });
  };

  /** Leaves site settings for the content view, unless unsaved settings are kept. */
  const closeConfig = async () => {
    if (await guardConfigChanges()) setView('content');
  };

  // Upload an image (paste/drop/pick) and return its hosted URL for the editor;
  // offered once the project tells whether the viewer uploads as a contributor.
  const onUploadImage = async (file: File): Promise<string | null> => {
    try {
      return (await uploadAsset.mutateAsync(file)).url;
    } catch (error) {
      toast.error(t(imageUploadErrorMessage(error)));
      return null;
    }
  };

  // Languages ordered default-first, then by position; pages grouped per language.
  const orderedLanguages = useMemo<Language[]>(
    () => [...(languages ?? [])].sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0) || a.position - b.position),
    [languages],
  );
  const pagesByLanguage = useMemo(() => {
    const map = new Map<string, PageNode[]>();
    for (const page of allPages ?? []) {
      const list = map.get(page.languageId) ?? [];
      list.push(page);
      map.set(page.languageId, list);
    }
    return map;
  }, [allPages]);
  const defaultLanguageId = orderedLanguages[0]?.id ?? null;

  const [selectedId, setSelectedId] = useState<string | null>(pageParam ?? null);
  // Follow ?page= deep links even when the editor is already mounted (e.g. a
  // second publish-issue link). Only reacts to the param changing, so it never
  // overrides a page the user picked from the tree afterwards.
  useEffect(() => {
    if (pageParam) {
      setSelectedId(pageParam);
    }
  }, [pageParam]);
  const firstPageId = useMemo(() => (allPages ?? []).find((p) => p.kind === 'PAGE')?.id ?? null, [allPages]);
  const selectedNode = useMemo(() => (allPages ?? []).find((p) => p.id === selectedId) ?? null, [allPages, selectedId]);
  // Without a selection the first page opens; selecting it keeps it open across the switch below.
  useEffect(() => {
    if (!selectedId && firstPageId) setSelectedId(firstPageId);
  }, [selectedId, firstPageId]);
  // Switching between main and change requests keeps the open page: ids map
  // through the main page a change-request copy was made from.
  const selectedMainId = useRef<{ id: string; mainId: string } | null>(null);
  useEffect(() => {
    if (selectedNode) selectedMainId.current = { id: selectedNode.id, mainId: selectedNode.sourcePageId ?? selectedNode.id };
  }, [selectedNode]);
  useEffect(() => {
    if (!allPages || !selectedId || allPages.some((p) => p.id === selectedId)) return;
    const known = selectedMainId.current;
    const mainId = known?.id === selectedId ? known.mainId : selectedId;
    const mappedId = allPages.find((p) => p.id === mainId || p.sourcePageId === mainId)?.id ?? null;
    setSelectedId((current) => (current === selectedId ? mappedId : current));
  }, [allPages, selectedId]);
  const selectedGroup = selectedNode?.kind === 'GROUP' ? selectedNode : null;
  const activeId = selectedGroup ? null : (selectedId ?? firstPageId);
  const activeTreeId = selectedId ?? activeId;

  const { data: page } = usePage(projectId, activeId ?? undefined);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [requestedRailTab, setRailTab] = useState<'comments' | 'ai'>('comments');
  const aiRail = aiDraft && !readOnly && !contributor;
  const railTab = aiRail ? requestedRailTab : 'comments';
  // The comments/AI rail starts closed (an empty "No comments yet" panel would
  // otherwise claim 300px on the first visit); the author's toggle is persisted.
  const [railOpen, setRailOpen] = useState(false);
  const railLabel = railOpen ? t(aiRail ? 'editor.hideRail' : 'editor.hideComments') : t(aiRail ? 'editor.showRail' : 'editor.showComments');
  useEffect(() => {
    try {
      setRailOpen(window.localStorage.getItem('nibleaf.editor.railOpen') === '1');
    } catch {
      // Keep the default layout when storage is unavailable.
    }
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem('nibleaf.editor.railOpen', railOpen ? '1' : '0');
    } catch {
      // ignore storage failures
    }
  }, [railOpen]);
  // Figma-style comment mode: click a block to anchor a comment; the rail shows the
  // threads. Comment mode is review-only (the editor goes non-editable).
  const [commentMode, setCommentMode] = useState(false);
  const [pendingAnchor, setPendingAnchor] = useState<{ quote: string; from: number; to: number } | null>(null);
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  // How the page body is edited: a visual canvas, rich text, or raw Markdown/MDX.
  // Preview is deliberately an action, not an editing mode: it opens the current
  // unpublished draft in its own tab through the authenticated preview route.
  const [editorMode, setEditorMode] = useState<'visual' | 'wysiwyg' | 'markdown'>('visual');
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem('nibleaf.editor.contentMode');
      setEditorMode(stored === 'wysiwyg' || stored === 'markdown' ? stored : 'visual');
    } catch {
      // Keep the default content mode when storage is unavailable.
    }
  }, []);
  // Unknown JSX components are represented by local opaque nodes. Inventory
  // them for the explanatory banner without locking the rest of the page.
  const unsupportedTags = useMemo(() => detectUnsupportedMdxTags(content), [content]);
  const effectiveMode = readOnly ? 'visual' : editorMode;
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [addLangOpen, setAddLangOpen] = useState(false);
  // The page whose settings dialog is open — independent of the active editor
  // page, so opening a page's settings from the tree does NOT switch what you're
  // editing.
  const [settingsForId, setSettingsForId] = useState<string | null>(null);
  const [langSettings, setLangSettings] = useState<Language | null>(null);
  // What's currently in sync with the server for the open page: its id + the
  // exact title/content we last loaded (or saved) and its revision stamp. Drives
  // re-seeding so the editor recovers when the server copy changes — without
  // clobbering edits — and pins autosaves to the page the draft was loaded from.
  const [synced, setSynced] = useState<ServerSnapshot | null>(null);

  // Resizable left sidebar (persisted). Clamp to a sensible range.
  const [sidebarWidth, setSidebarWidth] = useState(260);
  useEffect(() => {
    try {
      const stored = Number(window.localStorage.getItem('nibleaf.editor.sidebarWidth'));
      setSidebarWidth(stored >= 200 && stored <= 520 ? stored : 260);
    } catch {
      // Keep the default width when storage is unavailable.
    }
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem('nibleaf.editor.sidebarWidth', String(sidebarWidth));
    } catch {
      // Layout persistence is optional.
    }
  }, [sidebarWidth]);
  useEffect(() => {
    try {
      window.localStorage.setItem('nibleaf.editor.contentMode', editorMode);
    } catch {
      // ignore storage failures (private mode etc.)
    }
  }, [editorMode]);
  // Collapse the page-tree sidebar to give the canvas full width (Mintlify-style;
  // the toggle lives in the editor toolbar, not a breadcrumb). Persisted.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  useEffect(() => {
    try {
      setSidebarCollapsed(window.localStorage.getItem('nibleaf.editor.sidebarCollapsed') === '1');
    } catch {
      // Keep navigation visible when storage is unavailable.
    }
  }, []);
  useEffect(() => {
    try {
      window.localStorage.setItem('nibleaf.editor.sidebarCollapsed', sidebarCollapsed ? '1' : '0');
    } catch {
      // ignore storage failures
    }
  }, [sidebarCollapsed]);
  // On narrow viewports the page tree behaves as an on-demand drawer instead
  // of permanently consuming the editor canvas.
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  // Which per-language sections are collapsed in the page tree. Persisted.
  const [collapsedLangs, setCollapsedLangs] = useState<Set<string>>(() => {
    if (typeof window === 'undefined') {
      return new Set();
    }
    try {
      const raw = window.localStorage.getItem('nibleaf.editor.collapsedLangs');
      return raw ? new Set(JSON.parse(raw) as string[]) : new Set();
    } catch {
      return new Set();
    }
  });
  const persistLangs = (set: Set<string>) => {
    try {
      window.localStorage.setItem('nibleaf.editor.collapsedLangs', JSON.stringify([...set]));
    } catch {
      // ignore storage failures
    }
  };
  const toggleLang = (id: string) => {
    const next = new Set(collapsedLangs);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setCollapsedLangs(next);
    persistLangs(next);
  };
  // Adding a page/group to a collapsed language auto-expands it so the new node shows.
  const expandLang = (id: string) => {
    if (!collapsedLangs.has(id)) {
      return;
    }
    const next = new Set(collapsedLangs);
    next.delete(id);
    setCollapsedLangs(next);
    persistLangs(next);
  };

  // The active page's language drives the editor/preview text direction.
  const activeLanguage = useMemo(() => languages?.find((l) => l.id === page?.languageId), [languages, page?.languageId]);
  const activeLangDir: 'ltr' | 'rtl' = activeLanguage?.direction === 'RTL' ? 'rtl' : 'ltr';

  // Load the selected page into the local draft. Re-seed when switching pages, OR
  // when a NEWER server copy arrives while the draft is still clean (matches what
  // we last loaded/saved) — so an external update, a branch reload, or a
  // stale→fresh cache transition refreshes the editor without ever clobbering
  // unsaved edits. This runs during render (React's "adjust state while
  // rendering" pattern) rather than in an effect so no frame is ever committed
  // with a draft that belongs to a different page than `page`: the editor below
  // is keyed by page id and mounts straight onto the right document, and the
  // autosave effect can never observe the previous page's body under the new id.
  const hydration = nextHydration({ synced, draft: { title, content } }, page);
  if (hydration) {
    setSynced(hydration);
    setTitle(hydration.title);
    setContent(hydration.content);
    setStatus('idle');
  }

  const draftRef = useRef({ synced, draft: { title, content }, page });
  const updatePageRef = useRef(updatePage);
  useLayoutEffect(() => {
    draftRef.current = { synced, draft: { title, content }, page };
    updatePageRef.current = updatePage;
  }, [synced, title, content, page, updatePage]);
  const saveQueue = useMemo(
    () =>
      createEditorSaveQueue(async (draft: PageDraft) => {
        try {
          const saved = await updatePageRef.current.mutateAsync({ pageId: draft.id, body: { title: draft.title, content: draft.content } });
          setSynced((current) => (current?.id === draft.id ? { ...draft, updatedAt: saved.updatedAt } : current));
          const latest = draftRef.current;
          if (latest.synced?.id === draft.id) {
            setStatus(latest.draft.title === draft.title && latest.draft.content === draft.content ? 'saved' : 'saving');
          }
          return saved;
        } catch (error) {
          if (draftRef.current.synced?.id === draft.id) setStatus('error');
          throw error;
        }
      }),
    [],
  );
  const saveDraft = useDebouncer(
    (draft: PageDraft) => {
      void saveQueue.save(draft).catch(() => undefined);
    },
    { wait: 700, onUnmount: (debouncer) => debouncer.flush() },
  );

  // Hydration pins every draft to its page, including intentional empty bodies.
  useEffect(() => {
    if (readOnly || !page || !shouldAutosave({ synced, draft: { title, content } }, page)) {
      // Undoing back to the server copy must cancel an older queued draft.
      saveDraft.cancel();
      return;
    }
    setStatus('saving');
    saveDraft.maybeExecute({ id: page.id, title, content });
  }, [title, content, page, synced, saveDraft, readOnly]);

  const flushCurrentDraft = async () => {
    saveDraft.cancel();
    if (readOnly) return;
    let current = draftRef.current;
    if (!current.page || current.synced?.id !== current.page.id) {
      await saveQueue.settled();
      return;
    }
    // The author can undo to the original value while an older save is still
    // in flight. Persist that final value after the request, even though it
    // currently compares clean with the old hydration snapshot.
    if (!shouldFlushDraft(current, current.page, saveQueue.hasPending(), status === 'error')) {
      await saveQueue.settled();
      return;
    }
    const pageId = current.page.id;
    // Typing while a slow request runs must also reach the server before a
    // navigation or publish can proceed.
    for (;;) {
      const snapshot: PageDraft = { id: pageId, ...current.draft };
      setStatus('saving');
      await saveQueue.save(snapshot);
      current = draftRef.current;
      if (current.page?.id !== snapshot.id || (current.draft.title === snapshot.title && current.draft.content === snapshot.content)) return;
      saveDraft.cancel();
    }
  };

  const transitionInFlight = useRef(false);
  const runAfterSavingDraft = async ({ action }: { action: () => void }) => {
    if (transitionInFlight.current) return;
    transitionInFlight.current = true;
    try {
      await flushCurrentDraft();
      action();
    } catch {
      toast.error(t('editor.saveError'));
    } finally {
      transitionInFlight.current = false;
    }
  };

  useBlocker({
    shouldBlockFn: async () => {
      try {
        await flushCurrentDraft();
        return !(await guardConfigChanges());
      } catch {
        toast.error(t('editor.saveError'));
        return true;
      }
    },
    enableBeforeUnload: () =>
      (!readOnly && shouldAutosave(draftRef.current, draftRef.current.page)) || status === 'saving' || configDirtySources.current.size > 0,
  });

  const configIsSaved = () => {
    if (configDirtySources.current.size === 0) return true;
    toast.error(t('editor.saveConfigFirst'));
    return false;
  };
  const preparePublish = async () => {
    if (!configIsSaved()) return false;
    await flushCurrentDraft();
    return configIsSaved();
  };

  const saveDraftFirst = async () => {
    try {
      await flushCurrentDraft();
      return true;
    } catch {
      toast.error(t('editor.saveError'));
      return false;
    }
  };

  const openDraftPreview = async () => {
    if (!configIsSaved()) return;
    // Open synchronously so browsers treat this as a user-initiated popup. We
    // navigate it only after the current draft is safely stored server-side.
    const previewWindow = window.open('about:blank', '_blank');
    if (!previewWindow) {
      toast.error(t('editor.previewPopupBlocked'));
      return;
    }
    previewWindow.opener = null;

    const previewUrl = draftPreviewHref(projectId, {
      branchId: activeBranchId ?? undefined,
      languageId: page?.languageId,
      pageId: page?.id,
    });

    try {
      await flushCurrentDraft();
      if (!configIsSaved()) {
        previewWindow.close();
        return;
      }
      previewWindow.location.replace(previewUrl);
    } catch {
      previewWindow.close();
      toast.error(t('editor.previewSaveError'));
    }
  };

  const branchScope = activeBranchId ? { branchId: activeBranchId } : {};
  // React Query's pending state only appears on the next render. The ref closes
  // the same-frame double-click window immediately, so a slow request can never
  // create two pages or groups from repeated clicks.
  const creationInFlight = useRef(false);
  const addPage = (parentId: string | null, languageId: string) =>
    void runAfterSavingDraft({
      action: () => {
        if (creationInFlight.current) return;
        creationInFlight.current = true;
        createPage.mutate(
          // Localized placeholder title with a pinned 'untitled' slug: the server treats
          // that slug as a placeholder to swap for the real title's slug on first rename,
          // and deriving it from e.g. an Arabic title would strip to a broken 'page' slug.
          { title: t('editor.untitled'), slug: 'untitled', parentId, languageId, ...branchScope },
          {
            onSuccess: (created) => void runAfterSavingDraft({ action: () => setSelectedId(created.id) }),
            onError: (e) => toast.error(e instanceof Error ? e.message : t('editor.createFailed')),
            onSettled: () => {
              creationInFlight.current = false;
            },
          },
        );
      },
    });
  const addGroup = (languageId: string) =>
    void runAfterSavingDraft({
      action: () => {
        if (creationInFlight.current) return;
        creationInFlight.current = true;
        createPage.mutate(
          // The display title is localized, but the slug is pinned: deriving it from
          // a non-Latin title (e.g. Arabic) would strip to a broken 'page' slug.
          { title: t('editor.newGroup'), kind: 'GROUP', slug: 'new-group', languageId, ...branchScope },
          {
            onSuccess: (created) => {
              void runAfterSavingDraft({
                action: () => {
                  setSelectedId(created.id);
                  setSettingsForId(created.id);
                },
              });
            },
            onError: (e) => toast.error(e instanceof Error ? e.message : t('editor.createFailed')),
            onSettled: () => {
              creationInFlight.current = false;
            },
          },
        );
      },
    });

  // Raw Markdown is a focused workspace: the source editor gets the entire
  // application canvas while the page tree and comments/AI rail temporarily
  // disappear. Their persisted open/collapsed state is left untouched so the
  // previous layout returns when the author switches back to a visual mode.
  // The tree stays reachable through a toolbar button that floats it over the
  // canvas as a temporary overlay (never persisted; closed on page pick).
  const [focusedTreeOpen, setFocusedTreeOpen] = useState(false);
  const showPagesTrigger = useRef<HTMLButtonElement>(null);
  const restorePageTreeFocus = useRef(false);
  const closeFocusedTree = useCallback(() => {
    // Move focus before the tree becomes inert/aria-hidden. A page selected
    // below may briefly replace the toolbar with its loading state.
    showPagesTrigger.current?.focus();
    restorePageTreeFocus.current = true;
    setFocusedTreeOpen(false);
  }, []);
  const { markdownFocused, navigationCollapsed, treeOverlay, navigationHidden, showRail } = resolveEditorLayout({
    view,
    mode: effectiveMode,
    hasPage: Boolean(activeId && page),
    sidebarCollapsed,
    railOpen: railOpen && !contributor,
    focusedTreeOpen,
  });
  useEffect(() => {
    if (!markdownFocused) {
      setFocusedTreeOpen(false);
    }
  }, [markdownFocused]);
  useEffect(() => {
    if (restorePageTreeFocus.current && !treeOverlay && page && showPagesTrigger.current) {
      showPagesTrigger.current.focus();
      restorePageTreeFocus.current = false;
    }
  }, [treeOverlay, page]);
  useEffect(() => {
    if (!treeOverlay) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // A dialog opened from the tree (page settings) handles its own Escape.
      if (event.key === 'Escape' && !event.defaultPrevented) {
        closeFocusedTree();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [treeOverlay, closeFocusedTree]);

  // Comments on the active page — anchored highlights in the editor + the rail.
  // A change-request copy shares its main page's comments, which a merge keeps.
  const commentPageId = (activeId && (allPages ?? []).find((p) => p.id === activeId)?.sourcePageId) || activeId;
  const { data: pageComments } = useComments(projectId, contributor ? undefined : (commentPageId ?? undefined));
  const commentMarkers = useMemo(
    () => (pageComments ?? []).filter((c) => c.anchor?.quote).map((c) => ({ id: c.id, quote: c.anchor?.quote ?? '', resolved: c.resolved })),
    [pageComments],
  );
  const toggleCommentMode = () => {
    const next = !commentMode;
    if (next) {
      setEditorMode('visual');
      setRailOpen(true);
      setRailTab('comments');
    } else {
      setPendingAnchor(null);
    }
    setCommentMode(next);
  };

  const saveStatus = (
    <span className="hidden items-center gap-1.5 text-muted-foreground text-xs lg:flex">
      {status === 'saving' ? (
        <>
          <Loader2 className="size-3 animate-spin" /> {t('editor.savingShort')}
        </>
      ) : status === 'saved' ? (
        <>
          <Check className="size-3 text-primary" /> {t('editor.savedShort')}
        </>
      ) : null}
    </span>
  );

  const pageTitleInput = (
    <input
      aria-label={t('editor.pageTitlePlaceholder')}
      className="w-full min-w-0 rounded-sm border-0 bg-transparent font-semibold text-3xl leading-[1.2] tracking-tight outline-none placeholder:text-muted-foreground/40 focus-visible:ring-2 focus-visible:ring-ring/40 sm:text-[2.1rem]"
      dir="auto"
      lang={activeLanguage?.code}
      onChange={(event) => setTitle(event.target.value)}
      placeholder={t('editor.pageTitlePlaceholder')}
      readOnly={readOnly}
      value={title}
    />
  );

  const projectName = project?.name ? (
    <span className="hidden max-w-[200px] truncate font-medium text-foreground text-sm sm:inline" dir="auto">
      {project.name}
    </span>
  ) : null;

  // Top bar. Main: nav toggle + change requests on the left, Edit / configure /
  // preview / publish on the right. A change request gets its own header.
  const header = changeRequest ? (
    <ChangeRequestHeader
      projectId={projectId}
      changeRequest={changeRequest}
      tab="editor"
      back={{ to: '/app/projects/$projectId/editor', label: t('changeRequest.backToMain') }}
    >
      {saveStatus}
      {canEdit ? (
        <Button aria-label={t('project.preview')} onClick={() => void openDraftPreview()} size="sm" variant="outline" className="cursor-pointer">
          <Eye className="size-3.5" /> <span className="hidden md:inline">{t('project.preview')}</span>
        </Button>
      ) : null}
      {changeRequestDetail ? <StatusActions projectId={projectId} changeRequest={changeRequestDetail} prepare={saveDraftFirst} /> : null}
    </ChangeRequestHeader>
  ) : (
    <header className="flex h-14 shrink-0 items-center gap-1.5 border-border border-b bg-background px-2 sm:gap-2.5 sm:px-3">
      {view === 'config' ? (
        <button
          type="button"
          onClick={() => void closeConfig()}
          className={cn(BACK_CLASS, 'cursor-pointer')}
          title={t('editor.config.close')}
          aria-label={t('editor.config.close')}
        >
          <ChevronLeft className="size-4 rtl:-scale-x-100" />
          {projectName}
        </button>
      ) : (
        <>
          <SidebarTrigger />
          {projectName}
        </>
      )}
      {/* Divider only once the project name is loaded — otherwise it dangles next to the toggle. */}
      {project?.name ? <span className="hidden h-5 w-px bg-border sm:block" /> : null}
      {cr === undefined ? (
        <span className="hidden items-center gap-1.5 text-muted-foreground text-xs sm:flex" title={t('changeRequest.mainReadOnlyHint')}>
          <Lock className="size-3" /> {t('changeRequest.mainReadOnly')}
        </span>
      ) : null}
      <div className="ms-auto flex items-center gap-1 sm:gap-2">
        <ChangeRequestsMenu projectId={projectId} userId={session?.user.id} />
        {contributor ? null : (
          <>
            <Button
              aria-label={t('editor.mode.configuration')}
              size="sm"
              variant={view === 'config' ? 'secondary' : 'ghost'}
              className="cursor-pointer"
              onClick={() => {
                if (view === 'config') {
                  void closeConfig();
                  return;
                }
                setView('config');
                setSidebarCollapsed(false);
                setMobileSidebarOpen(true);
              }}
            >
              <SlidersHorizontal className="size-3.5" /> <span className="hidden md:inline">{t('editor.mode.configuration')}</span>
            </Button>
            <Button aria-label={t('project.preview')} onClick={() => void openDraftPreview()} size="sm" variant="outline" className="cursor-pointer">
              <Eye className="size-3.5" /> <span className="hidden md:inline">{t('project.preview')}</span>
            </Button>
            {project && (view === 'config' || !changeRequestPolicy(project.config).publishOnMerge) ? (
              <PublishControl project={project} initialPublishOpen={publishParam} beforePublish={preparePublish} />
            ) : null}
          </>
        )}
        <Button size="sm" className="cursor-pointer" onClick={startChangeRequest.start} disabled={cr !== undefined || startChangeRequest.isPending}>
          {startChangeRequest.isPending ? <Loader2 className="size-3.5 animate-spin" /> : <PenLine className="size-3.5" />} {t('changeRequest.edit')}
        </Button>
      </div>
    </header>
  );

  if (changeRequestUnavailable) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {header}
        <section className="grid flex-1 place-items-center px-6 text-center">
          <div className="max-w-sm">
            <Lock className="mx-auto size-7 text-muted-foreground" />
            <p className="mt-3 font-medium">{t(notYours ? 'changeRequest.notYours' : 'changeRequest.closed')}</p>
            <div className="mt-4 flex justify-center gap-2">
              <Button variant="outline" nativeButton={false} render={<Link to="/app/projects/$projectId/editor" params={{ projectId }} />}>
                {t('changeRequest.backToMain')}
              </Button>
              <Button nativeButton={false} render={<Link to="/app/projects/$projectId/changes" params={{ projectId }} />}>
                {t('changeRequest.backToList')}
              </Button>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header}

      {/* Editor grid: page-tree sidebar + canvas (+ comments rail). The single row is
        pinned to the container height (minmax(0,1fr)) so each column is bounded and
        its own overflow-y-auto scrolls — an implicit `auto` row would grow to the
        tallest column's content and break scrolling. */}
      <div
        className={cn(
          'relative grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)]',
          // The overlay leaves the grid (absolute), so the canvas must own the only column.
          !treeOverlay && 'lg:grid-cols-[var(--editor-sidebar)_1fr]',
          showRail && 'xl:grid-cols-[var(--editor-sidebar)_1fr_300px]',
        )}
        style={{ '--editor-sidebar': navigationCollapsed ? '0px' : `${sidebarWidth}px` } as CSSProperties}
      >
        {treeOverlay ? (
          <button
            type="button"
            aria-label={t('editor.hidePages')}
            className="absolute inset-0 z-20 cursor-default bg-background/40"
            onClick={closeFocusedTree}
          />
        ) : null}
        <aside
          className={cn(
            'relative flex min-h-0 flex-col overflow-hidden border-border border-e bg-sidebar/95',
            // Below lg the tree is an on-demand drawer; in the focused Markdown layout
            // it is a drawer at every size (the grid column stays collapsed).
            treeOverlay
              ? 'absolute inset-y-0 start-0 z-30 w-[min(85vw,320px)] shadow-xl'
              : 'max-lg:absolute max-lg:inset-y-0 max-lg:start-0 max-lg:z-30 max-lg:w-[min(85vw,320px)] max-lg:shadow-xl lg:bg-sidebar/40',
            !mobileSidebarOpen && !treeOverlay && 'max-lg:hidden',
            navigationHidden && 'invisible pointer-events-none border-e-0',
          )}
          aria-hidden={navigationHidden}
          inert={navigationHidden}
        >
          {!navigationCollapsed ? <SidebarResizer onResize={setSidebarWidth} /> : null}
          {/* Sidebar header: section label + the collapse control (lives ON the sidebar). */}
          <div className="flex h-12 shrink-0 items-center justify-between border-border border-b ps-3 pe-1.5">
            <span className="font-semibold text-[11px] text-muted-foreground uppercase tracking-wider">
              {view === 'config' ? t('editor.config.heading') : t('editor.pages')}
            </span>
            <Button
              size="icon-xs"
              variant="ghost"
              className="cursor-pointer"
              onClick={() => {
                if (treeOverlay) {
                  closeFocusedTree();
                } else if (window.matchMedia('(max-width: 1023px)').matches) {
                  setMobileSidebarOpen(false);
                } else {
                  setSidebarCollapsed(true);
                }
              }}
              aria-label={treeOverlay ? t('editor.hidePages') : t('editor.hideSidebar')}
              title={treeOverlay ? t('editor.hidePages') : t('editor.hideSidebar')}
            >
              <PanelLeftClose className="size-3.5 rtl:-scale-x-100" />
            </Button>
          </div>

          <ScrollArea className="min-h-0 flex-1">
            <div className="space-y-1 px-2 py-2">
              {view === 'config' ? (
                <ConfigSectionList
                  active={configSection}
                  onSelect={async (section) => {
                    if (section === configSection || !(await guardConfigChanges())) return;
                    setConfigSection(section);
                    setMobileSidebarOpen(false);
                  }}
                />
              ) : isPending ? (
                <p className="px-2 text-muted-foreground text-sm">{t('common.loading')}</p>
              ) : (
                <>
                  {orderedLanguages.map((lang) => {
                    const dir = lang.direction === 'RTL' ? 'rtl' : 'ltr';
                    const langPages = pagesByLanguage.get(lang.id) ?? [];
                    const langCollapsed = collapsedLangs.has(lang.id);
                    return (
                      <div key={lang.id} className="mb-2">
                        {/* Language section header — click the label to collapse/expand */}
                        <div className="group flex items-center justify-between rounded-md px-1 py-1.5 hover:bg-muted/40">
                          <button
                            type="button"
                            onClick={() => toggleLang(lang.id)}
                            aria-expanded={!langCollapsed}
                            title={langCollapsed ? t('editor.expand') : t('editor.collapse')}
                            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 font-semibold text-[12.5px] text-foreground"
                            dir={dir}
                          >
                            <ChevronRight
                              className={cn(
                                'size-3.5 shrink-0 text-muted-foreground transition-transform',
                                langCollapsed ? 'rtl:rotate-180' : 'rotate-90',
                              )}
                            />
                            <Languages className="size-3.5 shrink-0 text-muted-foreground" />
                            {/* The label owns the row's flexible space: the code lives in its
                            tooltip and the badge never shrinks, so "English" only truncates
                            when the sidebar is genuinely too narrow for it. */}
                            <span className="min-w-0 truncate" title={`${lang.label} (${lang.code})`}>
                              {lang.label}
                            </span>
                            {lang.isDefault ? (
                              <span className="shrink-0 rounded bg-accent px-1.5 py-0.5 font-medium text-[9px] text-accent-foreground">
                                {t('editor.default')}
                              </span>
                            ) : null}
                          </button>
                          <div className="flex shrink-0 gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
                            {readOnly && !contributor ? (
                              <Button
                                size="icon-xs"
                                variant="ghost"
                                className="cursor-pointer"
                                onClick={() => setLangSettings(lang)}
                                aria-label={t('editor.langSettings.settings')}
                                title={t('editor.langSettings.settings')}
                              >
                                <Settings2 className="size-3" />
                              </Button>
                            ) : null}
                            {readOnly ? null : (
                              <>
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  className="cursor-pointer"
                                  onClick={() => {
                                    expandLang(lang.id);
                                    addGroup(lang.id);
                                  }}
                                  aria-label={t('editor.newGroup')}
                                  title={t('editor.newGroup')}
                                  disabled={createPage.isPending}
                                >
                                  <FolderPlus className="size-3" />
                                </Button>
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  className="cursor-pointer"
                                  onClick={() => {
                                    expandLang(lang.id);
                                    addPage(null, lang.id);
                                  }}
                                  aria-label={t('editor.newPage')}
                                  title={t('editor.newPage')}
                                  disabled={createPage.isPending}
                                >
                                  <Plus className="size-3" />
                                </Button>
                              </>
                            )}
                          </div>
                        </div>

                        {/* This language's page tree — Notion-style drag-and-drop */}
                        {langCollapsed ? null : (
                          <div className="space-y-0.5" dir={dir}>
                            {langPages.length === 0 ? (
                              <p className="px-2 py-1 text-[12px] text-muted-foreground/70">{t('editor.noPagesYet')}</p>
                            ) : (
                              <SortablePageTree
                                pages={langPages}
                                activeId={activeTreeId}
                                treeKey={lang.id}
                                onSelect={(id) => {
                                  void runAfterSavingDraft({
                                    action: () => {
                                      if (treeOverlay) closeFocusedTree();
                                      setSelectedId(id);
                                      setMobileSidebarOpen(false);
                                      setFocusedTreeOpen(false);
                                    },
                                  });
                                }}
                                onAddChild={readOnly ? undefined : (parentId) => addPage(parentId, lang.id)}
                                onSettings={readOnly ? undefined : (id) => void runAfterSavingDraft({ action: () => setSettingsForId(id) })}
                                onMove={readOnly ? undefined : (items) => reorderPages.mutate({ items })}
                              />
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Add a language */}
                  {readOnly && !contributor ? (
                    <button
                      type="button"
                      onClick={() => setAddLangOpen(true)}
                      className="mt-2 flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground text-sm hover:bg-muted hover:text-foreground"
                    >
                      <Plus className="size-3.5" /> {t('editor.addLanguage')}
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </ScrollArea>
          <AddLanguageDialog projectId={projectId} open={addLangOpen} onOpenChange={setAddLangOpen} onCreated={() => setAddLangOpen(false)} />
          {langSettings ? (
            <LanguageSettingsDialog
              projectId={projectId}
              language={langSettings}
              open={Boolean(langSettings)}
              onOpenChange={(o) => !o && setLangSettings(null)}
            />
          ) : null}
          {settingsForId
            ? (() => {
                const target = (allPages ?? []).find((p) => p.id === settingsForId);
                // A save can finish before the tree refetch. Use its current
                // title so saving settings cannot restore the stale tree title.
                const settingsPage = target && synced?.id === target.id ? { ...target, title: synced.title } : target;
                return settingsPage ? (
                  <PageSettingsDialog
                    projectId={projectId}
                    branchId={activeBranchId}
                    page={settingsPage}
                    open
                    onOpenChange={(o) => !o && setSettingsForId(null)}
                  />
                ) : null;
              })()
            : null}
        </aside>

        {/* Main area: site configuration */}
        {view === 'config' ? (
          <section className="min-h-0 min-w-0 overflow-y-auto">
            {/* A muted overline so it reads as "Site configuration › <section>"
            rather than competing with each section's own heading. */}
            <div className="flex items-center justify-between gap-2 border-border border-b py-2 ps-6 pe-3">
              <span className="font-semibold text-[11px] text-muted-foreground uppercase tracking-wider">{t('editor.config.heading')}</span>
              <Button
                size="icon-xs"
                variant="ghost"
                className="cursor-pointer"
                onClick={() => void closeConfig()}
                aria-label={t('editor.config.close')}
                title={t('editor.config.close')}
              >
                <X className="size-3.5" />
              </Button>
            </div>
            <div className="mx-auto w-full max-w-6xl px-5 pt-7 pb-32 sm:px-8">
              {project ? (
                <div className={cn('w-full', configSection === 'themes' ? 'max-w-6xl' : 'max-w-4xl')}>
                  <ConfigDirtyProvider report={reportConfigDirty}>
                    <ConfigSection project={project} section={configSection} />
                  </ConfigDirtyProvider>
                </div>
              ) : (
                <p className="text-muted-foreground text-sm">{t('common.loading')}</p>
              )}
            </div>
          </section>
        ) : selectedGroup ? (
          <section className="grid place-items-center px-6 text-center">
            <div className="max-w-sm">
              <FolderPlus className="mx-auto size-7 text-muted-foreground" />
              <h1 className="mt-3 font-semibold text-xl tracking-tight">{selectedGroup.title}</h1>
              <p className="mt-1 text-muted-foreground text-sm">{t('editor.groupSelectedHint')}</p>
              {readOnly ? null : (
                <div className="mt-4 flex justify-center gap-2">
                  <Button variant="outline" onClick={() => void runAfterSavingDraft({ action: () => setSettingsForId(selectedGroup.id) })}>
                    <Settings2 className="size-4" /> {t('editor.pageSettings.title')}
                  </Button>
                  {selectedGroup.languageId ? (
                    <Button disabled={createPage.isPending} onClick={() => addPage(selectedGroup.id, selectedGroup.languageId)}>
                      <Plus className="size-4" /> {t('editor.newPage')}
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
          </section>
        ) : activeId && !page ? (
          <section className="grid place-items-center text-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </section>
        ) : activeId && page ? (
          /* Main area: page editor */
          <section className="flex min-h-0 min-w-0 flex-col">
            {status === 'error' ? (
              <div
                role="alert"
                className="flex flex-wrap items-center gap-3 border-destructive/30 border-b bg-destructive/5 px-4 py-3 text-destructive text-sm"
              >
                <TriangleAlert className="size-4 shrink-0" />
                <span className="min-w-0 flex-1">{t('editor.saveError')}</span>
                <Button size="sm" variant="outline" onClick={() => void runAfterSavingDraft({ action: () => undefined })}>
                  {t('editor.retrySave')}
                </Button>
              </div>
            ) : null}
            {/* Editor toolbar: re-expand affordance (when the sidebar is collapsed) + the
            document mode/view controls. */}
            <div className="flex min-h-12 flex-wrap items-center gap-1 border-border border-b px-2 py-1.5 sm:gap-2 sm:px-4 sm:py-0">
              {markdownFocused ? (
                // The focused layout hides the tree; this floats it over the canvas so
                // the author can still switch pages without leaving Markdown mode.
                <Button
                  ref={showPagesTrigger}
                  size="icon-sm"
                  variant="ghost"
                  className="cursor-pointer"
                  onClick={() => setFocusedTreeOpen(true)}
                  aria-expanded={treeOverlay}
                  aria-label={t('editor.showPages')}
                  title={t('editor.showPages')}
                >
                  <PanelLeftOpen className="size-4 rtl:-scale-x-100" />
                </Button>
              ) : !mobileSidebarOpen ? (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  className={cn('cursor-pointer', !sidebarCollapsed && 'lg:hidden')}
                  onClick={() => {
                    setSidebarCollapsed(false);
                    setMobileSidebarOpen(true);
                  }}
                  aria-label={t('editor.showSidebar')}
                  title={t('editor.showSidebar')}
                >
                  <PanelLeftOpen className="size-4 rtl:-scale-x-100" />
                </Button>
              ) : null}
              {readOnly ? (
                <span className="ms-auto" />
              ) : (
                <SegmentedControl density="compact" className="ms-auto">
                  <SegButton active={effectiveMode === 'visual'} onClick={() => setEditorMode('visual')} icon={<Pencil className="size-3.5" />}>
                    {t('editor.mode.visual')}
                  </SegButton>
                  <SegButton active={effectiveMode === 'wysiwyg'} onClick={() => setEditorMode('wysiwyg')} icon={<TypeIcon className="size-3.5" />}>
                    {t('editor.mode.wysiwyg')}
                  </SegButton>
                  <SegButton active={effectiveMode === 'markdown'} onClick={() => setEditorMode('markdown')} icon={<Code2 className="size-3.5" />}>
                    {t('editor.mode.markdown')}
                  </SegButton>
                </SegmentedControl>
              )}
              {contributor ? null : (
                <Button
                  size="sm"
                  variant={commentMode ? 'secondary' : 'ghost'}
                  aria-pressed={commentMode}
                  className={cn('cursor-pointer', commentMode && 'bg-amber-500/15 text-amber-800 ring-1 ring-amber-500/35 dark:text-amber-300')}
                  onClick={toggleCommentMode}
                  title={t('editor.comments.mode')}
                >
                  <MessageSquare className="size-4" />
                  <span className="hidden md:inline">{commentMode ? t('editor.comments.commenting') : t('editor.comments.mode')}</span>
                </Button>
              )}
              {readOnly ? null : (
                <>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="cursor-pointer"
                    onClick={() => activeId && void runAfterSavingDraft({ action: () => setSettingsForId(activeId) })}
                    aria-label={t('editor.pageSettings.title')}
                    title={t('editor.pageSettings.title')}
                  >
                    <Settings2 className="size-4" />
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="cursor-pointer"
                    aria-label={t('editor.deletePage')}
                    title={t('editor.deletePage')}
                    onClick={async () => {
                      const ok = await confirm({
                        title: t('editor.deletePage'),
                        description: t('editor.deletePageConfirm'),
                        confirmLabel: t('editor.deletePage'),
                        destructive: true,
                      });
                      if (ok) {
                        void runAfterSavingDraft({
                          action: () =>
                            deletePage.mutate(page.id, {
                              onSuccess: () => setSelectedId(null),
                              onError: (error) => toast.error(error.message),
                            }),
                        });
                      }
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </>
              )}
              {!markdownFocused && !contributor ? (
                <Button
                  aria-label={railLabel}
                  aria-pressed={railOpen}
                  className="hidden cursor-pointer xl:inline-flex"
                  onClick={() => setRailOpen((v) => !v)}
                  size="icon-sm"
                  title={railLabel}
                  variant={railOpen ? 'secondary' : 'ghost'}
                >
                  <PanelRight className="size-4" />
                </Button>
              ) : null}
            </div>

            <div
              className={cn(
                'min-h-0 flex-1',
                effectiveMode === 'markdown'
                  ? 'flex flex-col overflow-hidden'
                  : effectiveMode === 'wysiwyg'
                    ? 'flex flex-col overflow-hidden'
                    : 'overflow-y-auto px-4 py-6 sm:px-7 sm:py-8',
              )}
            >
              {unsupportedTags.length > 0 && effectiveMode !== 'markdown' ? (
                <div
                  className={cn(
                    'flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-[13px] text-amber-700 leading-snug dark:text-amber-300',
                    effectiveMode === 'wysiwyg' ? 'mx-4 mt-4 sm:mx-7' : 'mx-auto mb-5 max-w-[720px]',
                  )}
                  role="status"
                >
                  <TriangleAlert className="mt-0.5 size-4 shrink-0" />
                  <p>{t('editor.unsupportedMdx.banner', { tags: unsupportedTags.join(', ') })}</p>
                </div>
              ) : null}
              {/* Visual mode keeps its reading measure. Rich Text and Markdown
              render their toolbar and title inside their full-height canvas. */}
              {effectiveMode === 'visual' ? <div className="mx-auto max-w-[720px]">{pageTitleInput}</div> : null}
              {effectiveMode === 'visual' || effectiveMode === 'wysiwyg' ? (
                // .ProseMirror self-centers at the 720px measure (tiptap.css), leaving a
                // gutter for the block handle — so it is NOT wrapped in a narrow box.
                // Keyed by page id: every page gets its own TipTap instance, so a
                // document can never linger across a page switch.
                <TiptapEditor
                  key={page.id}
                  value={content}
                  onChange={setContent}
                  editable={!readOnly || commentMode}
                  className={effectiveMode === 'wysiwyg' ? 'min-h-0 flex-1' : undefined}
                  dir={activeLangDir}
                  lang={activeLanguage?.code}
                  style={typographyVars(project?.config?.typography)}
                  onUpload={project ? onUploadImage : undefined}
                  comments={commentMarkers}
                  activeCommentId={activeCommentId}
                  commentMode={commentMode}
                  onAddComment={(anchor) => {
                    setPendingAnchor(anchor);
                    setRailOpen(true);
                    setRailTab('comments');
                  }}
                  titleSlot={effectiveMode === 'wysiwyg' ? pageTitleInput : undefined}
                  variant={effectiveMode === 'wysiwyg' ? 'wysiwyg' : 'visual'}
                />
              ) : (
                <MarkdownSourceEditor
                  key={page.id}
                  dir={activeLangDir}
                  label={t('editor.markdownPlaceholder')}
                  value={content}
                  onChange={setContent}
                  placeholder={t('editor.markdownPlaceholder')}
                  titleSlot={pageTitleInput}
                />
              )}
            </div>
          </section>
        ) : (
          <section className="grid place-items-center text-center">
            <div>
              <FileText className="mx-auto size-7 text-muted-foreground" />
              <p className="mt-3 font-medium">{t('editor.noPageSelected')}</p>
              <p className="mt-1 text-muted-foreground text-sm">{t('editor.noPageSelectedHint')}</p>
              {defaultLanguageId && !readOnly ? (
                <Button className="mt-4 cursor-pointer" disabled={createPage.isPending} onClick={() => addPage(null, defaultLanguageId)}>
                  <Plus className="size-4" /> {t('editor.newPage')}
                </Button>
              ) : null}
            </div>
          </section>
        )}

        {/* Right rail: Figma-style tabbed panel — Comments / AI */}
        {showRail && activeId ? (
          <aside className="hidden min-h-0 flex-col overflow-hidden border-border border-s bg-sidebar/40 xl:flex">
            <Tabs value={railTab} onValueChange={(value) => setRailTab(value === 'ai' ? 'ai' : 'comments')} className="flex min-h-0 flex-1 flex-col">
              {aiRail ? (
                <TabsList className="m-2 self-start">
                  <TabsTrigger value="comments">{t('editor.comments')}</TabsTrigger>
                  <TabsTrigger value="ai">{t('editor.ai')}</TabsTrigger>
                </TabsList>
              ) : null}
              <div className={cn('min-h-0 flex-1 overflow-y-auto p-4', aiRail && 'pt-0')}>
                {railTab === 'comments' ? (
                  <CommentsPanel
                    pageId={commentPageId}
                    projectId={projectId}
                    pendingAnchor={pendingAnchor}
                    onClearPending={() => setPendingAnchor(null)}
                    activeCommentId={activeCommentId}
                    onSelectComment={setActiveCommentId}
                    commentMode={commentMode}
                  />
                ) : (
                  <AiAssist content={content} onContentChange={setContent} projectId={projectId} />
                )}
              </div>
            </Tabs>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

/** A segmented-control button used for the editor mode toggle (Visual / Rich text / Markdown). */
function SegButton({
  active,
  onClick,
  icon,
  children,
  disabled = false,
  title,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <SegmentedControlItem
      active={active}
      aria-label={typeof children === 'string' ? children : title}
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
    >
      {icon}
      <span className="hidden sm:inline">{children}</span>
    </SegmentedControlItem>
  );
}

/** Drag handle on the sidebar's inline-end edge to resize it (200–520px). Width
 *  is derived from the aside's box so it's correct in both LTR and RTL. */
function SidebarResizer({ onResize }: { onResize: (width: number) => void }) {
  const dragging = useRef(false);
  return (
    <div
      aria-hidden
      onPointerDown={(event) => {
        event.preventDefault();
        dragging.current = true;
        (event.target as HTMLElement).setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (!dragging.current) {
          return;
        }
        const aside = (event.currentTarget as HTMLElement).closest('aside');
        if (!aside) {
          return;
        }
        const rect = aside.getBoundingClientRect();
        const rtl = getComputedStyle(aside).direction === 'rtl';
        const width = rtl ? rect.right - event.clientX : event.clientX - rect.left;
        onResize(Math.min(520, Math.max(200, Math.round(width))));
      }}
      onPointerUp={(event) => {
        dragging.current = false;
        (event.target as HTMLElement).releasePointerCapture(event.pointerId);
      }}
      className="absolute inset-y-0 end-0 z-20 hidden w-1.5 translate-x-1/2 cursor-col-resize lg:block rtl:-translate-x-1/2"
    >
      <div className="mx-auto h-full w-px bg-transparent transition-colors hover:bg-primary/50" />
    </div>
  );
}
