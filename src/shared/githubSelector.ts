// What a GitHub repository selector (`host/owner/name`) is, shared by the main process's repository identity and
// the bench fixture, so a selector one accepts the other cannot refuse.

import { isRepositoryPart } from './appBootstrap';

export function validGitHubRepositorySelector(value: string): boolean {
  const parts = value.split('/');
  return parts.length === 3 && parts.every(isRepositoryPart);
}
