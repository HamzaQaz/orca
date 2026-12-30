import * as z from 'zod'
import { salvagedOptional } from '../../../../../src/shared/validation/zod-salvage'
import { translate } from '../../../i18n/mobile-i18n'

// No ok member means the host’s legacy unstructured success.
export type GitHubPrMutationStatus =
  | { readonly structured: false }
  | {
      readonly structured: true
      readonly ok: unknown
      readonly error: unknown
      readonly commentId?: number
      readonly bodyNotSent?: boolean
    }

/** The comment a write created; hosts send it so the phone can find it in the list it reads next. */
export const createdCommentSchema = salvagedOptional('comment', z.looseObject({ id: z.number() }))

/** The phone's own text when the host could not merge a description; every other unsent body carries an errorCode. */
export function unmergedBodyError(reply: Record<string, unknown>): string | undefined {
  return reply.bodyNotSent === true && reply.errorCode === undefined
    ? translate('session.usePrTextAction.updateFailed', 'Failed to update pull request.')
    : undefined
}

// Require presence of ok, not its type: callers compare it to true and safely inspect string/object errors.
const mutationStatusEnvelopeSchema = z
  .looseObject({ ok: z.unknown(), error: z.unknown().optional(), comment: createdCommentSchema })
  .transform((reply): GitHubPrMutationStatus => ({
    structured: true,
    ok: reply.ok,
    error: unmergedBodyError(reply) ?? reply.error,
    commentId: reply.comment?.id,
    bodyNotSent: reply.bodyNotSent === true
  }))

// Keep the envelope arm first; other payloads, including void, retain legacy unstructured-success semantics.
const mutationVoidSchema = z
  .unknown()
  .transform((): GitHubPrMutationStatus => ({ structured: false }))

export const githubPrMutationStatusSchemas = [
  mutationStatusEnvelopeSchema,
  mutationVoidSchema
] as const

// Require a boolean so protocol drift cannot look like an ordinary declined mutation.
export const githubPrMutationConfirmationSchema = z.boolean()
