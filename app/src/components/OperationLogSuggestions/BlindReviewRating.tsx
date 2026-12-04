import { useEffect, useState } from 'react'
import { useCommentAuthor } from '../../contexts/GoogleAuthContext'
import type { NotebookComparison } from '../../lib/operationLog/comparisons'
import type { parser_pb } from '../../runme/client'
import { BlindNotebookContext } from './BlindNotebookContext'

type Outcome = NonNullable<NotebookComparison['blindReviews']>[number]['outcome']
const button = 'rounded border border-nb-border px-2 py-1 text-sm disabled:opacity-40'

/** Mounted for one frozen review scope. Opening context counts for this attempt even after collapse. */
export function BlindReviewRating({ notebook, reviewed, events, blocked, disabled, submit }: {
  notebook: parser_pb.Notebook
  reviewed: Set<string>
  events?: NotebookComparison['blindReviews']
  blocked: boolean
  disabled: boolean
  submit: (outcome: Outcome, contextOpened: boolean) => Promise<boolean>
}) {
  const author = useCommentAuthor()
  const [principal, setPrincipal] = useState<string>()
  const [contextOpened, setContextOpened] = useState(false)
  const [resumed, setResumed] = useState<string>()
  const hasEvents = Boolean(events?.length)
  useEffect(() => {
    let active = true
    if (hasEvents) void author().then(identity => {
      if (active) setPrincipal(identity.authenticatedPrincipal)
    })
    return () => { active = false }
  }, [hasEvents, author])
  const previous = principal && events?.filter(event =>
    !event.supersededBy && event.author.authenticatedPrincipal === principal).at(-1)
  return <>
    <BlindNotebookContext notebook={notebook} reviewed={reviewed} onOpen={() => setContextOpened(true)} />
    <p className="text-sm">Your rating leaves the notebook text unchanged.</p>
    {blocked ? <p>A prediction was shown for this cell comparison. Select another comparison for blind review.</p>
      : previous && previous.outcome !== 'need_more_context' ? <p role="status">Verdict recorded.</p>
      : previous && previous.recordId !== resumed ? <div>
        <p role="status">Left unrated.</p>
        <button type="button" className={button} onClick={() => setResumed(previous.recordId)}>Resume rating</button>
      </div> : <div className="flex gap-2">
        {([['good_enough','Keep as submitted'], ['needs_more_work','Request changes'],
          ['need_more_context','Need more context']] as const).map(([outcome, label]) =>
          <button key={outcome} type="button" className={button} disabled={disabled}
            onClick={() => void submit(outcome, contextOpened)}>{label}</button>)}
      </div>}
  </>
}
