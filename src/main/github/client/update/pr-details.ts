import { invalidateReviewLookupsAfterPRMutation } from '../../pull-requests/refresh/pr-mutation-review-invalidation'
import { ghExecFileAsync } from '../../../git/command-runner/hosted-cli/gh-exec-file'
import { acquire, release } from '../../execution/github-operation-slots'
import { classifyPullRequestUpdateError } from '../../api/gh-error-classification'
import type { LocalGitExecOptions } from '../../repositories/github-repository-identity'
import {
  resolveGitHubRepoExecution,
  type GitHubRepoExecOptions
} from '../../repositories/github-api-repository'
import type { GitHubRepositoryIdentity as GitHubApiRepository } from '#shared/github/repositories/repository-identity'
import { codeHostFailure, classifiedFailure } from '#shared/source-control/code-host-failure-copy'
import type {
  GitHubDescriptionEdit,
  GitHubDescriptionNotSaved
} from '#shared/work-items/issue-mutation-types'
import { DESCRIPTION_NOT_SAVED, mergeDescriptionEdit } from '../../work-items/description-merge'

async function patchPullRequest(
  repository: GitHubApiRepository,
  prNumber: number,
  payload: { title?: string; body?: string },
  ghOptions: GitHubRepoExecOptions
): Promise<void> {
  await ghExecFileAsync(
    [
      'api',
      '-X',
      'PATCH',
      `repos/${repository.owner}/${repository.repo}/pulls/${prNumber}`,
      '-H',
      'Content-Type: application/json; charset=utf-8',
      '--input',
      '-'
    ],
    {
      ...ghOptions,
      stdin: JSON.stringify(payload)
    }
  )
}

export async function updatePRTitle(
  repoPath: string,
  prNumber: number,
  title: string,
  connectionId?: string | null,
  prRepo?: GitHubApiRepository | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<boolean> {
  const { ownerRepo, ghOptions } = await resolveGitHubRepoExecution(
    repoPath,
    prRepo,
    connectionId,
    localGitOptions
  )
  if (!ownerRepo) {
    return false
  }
  await acquire()
  try {
    await patchPullRequest(ownerRepo, prNumber, { title }, ghOptions)
    return true
  } catch (err) {
    console.warn('updatePRTitle failed:', err)
    return false
  } finally {
    invalidateReviewLookupsAfterPRMutation(repoPath, connectionId)
    release()
  }
}

export async function updatePRDetails(
  repoPath: string,
  prNumber: number,
  updates: { title?: string; body?: string } & GitHubDescriptionEdit,
  connectionId?: string | null,
  prRepo?: GitHubApiRepository | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<{ ok: true } | ({ ok: false; error: string } & GitHubDescriptionNotSaved)> {
  const { ownerRepo, ghOptions } = await resolveGitHubRepoExecution(
    repoPath,
    prRepo,
    connectionId,
    localGitOptions
  )
  if (!ownerRepo) {
    return codeHostFailure('github.repoUnresolved')
  }

  const payload: { title?: string; body?: string } = {}
  if (updates.title !== undefined) {
    const title = updates.title.trim()
    if (!title) {
      return codeHostFailure('titleRequired')
    }
    payload.title = title
  }
  if (updates.body !== undefined) {
    payload.body = updates.body
  }
  if (payload.title === undefined && payload.body === undefined) {
    return { ok: true }
  }

  const { body, baseBody, unconfirmedBodies } = updates
  let bodySent = false
  await acquire()
  try {
    if (body !== undefined && baseBody !== undefined) {
      const { stdout } = await ghExecFileAsync(
        ['api', `repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls/${prNumber}`],
        ghOptions
      )
      const current: { body?: string | null } = JSON.parse(stdout)
      const edit = { body, baseBody, unconfirmedBodies }
      const merged = await mergeDescriptionEdit(edit, current.body ?? '')
      if (merged === null) {
        return { ok: false, error: DESCRIPTION_NOT_SAVED, bodyNotSent: true }
      }
      payload.body = merged
    }
    bodySent = body !== undefined
    await patchPullRequest(ownerRepo, prNumber, payload, ghOptions)
    return { ok: true }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : typeof err === 'string' ? err : 'Unknown error'
    const failure = classifiedFailure(classifyPullRequestUpdateError(message))
    return body === undefined || bodySent ? failure : { ...failure, bodyNotSent: true }
  } finally {
    invalidateReviewLookupsAfterPRMutation(repoPath, connectionId)
    release()
  }
}
