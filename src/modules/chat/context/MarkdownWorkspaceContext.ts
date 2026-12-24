import { createContext, useContext } from 'react';

/**
 * The project, or the open session's worktree, that file references in the
 * transcript resolve against.
 *
 * Markdown is rendered deep inside the transcript (messages, tool results,
 * streaming halves) and none of those call sites know the selected project.
 * ChatInterface provides it once so `![alt](imagenes/foto.png)` can be fetched
 * through the authenticated project files route instead of failing as a bare
 * `<img src>` against the web origin.
 */
type MarkdownWorkspace = {
  /** The id files are read through, or null outside a project. */
  projectId: string | null;
  /** The folder paths are shown relative to. */
  rootPath?: string;
  /** The session's folder is still being looked up, so no `projectId` is not yet a failure. */
  isLoading?: boolean;
};

export const MarkdownWorkspaceContext = createContext<MarkdownWorkspace>({ projectId: null });

/** Used by the transcript's images and file lists to read from the folder the session works in. */
export function useMarkdownWorkspace(): MarkdownWorkspace {
  return useContext(MarkdownWorkspaceContext);
}
