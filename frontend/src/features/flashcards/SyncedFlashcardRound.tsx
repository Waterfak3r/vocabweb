import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Flashcard } from '../../components/word/Flashcard'
import { ShortcutHint } from '../../components/word/ShortcutHint'
import { MeaningText } from '../../components/word/ZhMeaningText'
import type { EnglishAccent } from '../../data/pronunciationPreferences'
import { localLearningDay } from '../../data/reviewSchedule'
import { StudyRoundSyncer, flushStoredStudyOutbox } from '../../data/studyRoundOutbox'
import type { FlashcardDisplayPreferences } from '../../data/studyPreferences'
import { shortcutLabel, type StudyShortcutPreferences } from '../../data/studyShortcuts'
import {
  WorkspaceApiError,
  getWorkspaceApi,
  type LearningQueueItem,
  type LearningVerdict,
  type StudyChoiceOption,
  type StudyDashboard,
  type StudyReviewPreview,
  type StudyRoundMistake,
  type StudyRoundMode,
  type StudyRoundScope,
  type StudyRoundTask,
  type StudyRoundView,
} from '../../data/workspaceApi'
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts'
import { usePronounce } from '../../hooks/usePronounce'
import { glossLines, singleLineGloss } from '../../domain/zhMeaningEmphasis'
import { meaningChoiceShortcutIndex } from '../../lib/keyboard'
import { applyLocalAnswer, newUuid, progressOf, type RoundProgress, type RoundResponse } from './roundEngine'

type SyncedFlashcardRoundProps = {
  wordbookId: string
  mode: StudyRoundMode
  scope: StudyRoundScope
  preferences: FlashcardDisplayPreferences
  shortcuts: StudyShortcutPreferences
  accent: EnglishAccent
  onProgressCommitted?: () => void
  /** Offered once today's standard round is used up: reopen the window on the ahead scope. */
  onStudyAhead?: () => void
  onClose: () => void
}

function scopeLabel(scope: StudyRoundScope, mode: StudyRoundMode) {
  if (scope === 'backlog') return '清理历史积压'
  if (scope === 'ahead') return mode === 'new' ? '提前学习' : '提前复习'
  return '今日任务'
}

/** Plain-language distance to a due instant (the 04:00 start of a learning day). */
export function dueLabel(due: string | undefined, now = Date.now()) {
  const dueMs = due ? Date.parse(due) : Number.NaN
  if (!Number.isFinite(dueMs)) return ''
  const days = localLearningDay(dueMs) - localLearningDay(now)
  if (days <= 0) return '今天'
  if (days === 1) return '明天'
  if (days === 2) return '后天'
  if (days < 30) return `${days} 天后`
  if (days < 365) return `${Math.round(days / 30)} 个月后`
  return '1 年后'
}

function previewFor(preview: StudyReviewPreview | undefined, verdict: LearningVerdict) {
  if (!preview || preview.alreadyRatedToday) return ''
  return dueLabel(preview[verdict])
}

function emptyRoundCopy(scope: StudyRoundScope, mode: StudyRoundMode) {
  if (mode === 'new') return scope === 'ahead'
    ? { title: '暂无可提前学习的新词', body: '当前词本里的未学习单词已经安排完毕。' }
    : { title: '今日新词已完成', body: '当前没有需要学习的新词，可以稍后再来。' }
  if (scope === 'backlog') return { title: '没有历史积压', body: '当前无需清理逾期复习任务。' }
  if (scope === 'ahead') return { title: '暂无可提前复习的单词', body: '当前单词都还未进入可提前复习的范围。' }
  return { title: '今日复习已完成', body: '当前没有到期的复习任务。' }
}

/** Same short gloss the server uses for the end-of-group list (first Chinese line, else first definition). */
function shortMeaning(item: LearningQueueItem | undefined): { pos?: string; definition?: string } {
  if (!item) return {}
  const first = item.meanings.find((meaning) => meaning.definition.trim()) ?? item.meanings[0]
  const zh = item.zhMeaning ? glossLines(item.zhMeaning)[0] : undefined
  const definition = zh || first?.definition.trim()
  // A Chinese line carries its own part of speech (`vt. 放弃`); the English one would not match it.
  const pos = zh ? undefined : first?.pos?.trim() || undefined
  return { ...(pos ? { pos } : {}), ...(definition ? { definition } : {}) }
}

type UndoEntry = { before: RoundProgress; ratedBefore: ReadonlySet<string>; operationId: string }
/** The card just answered, still on screen while the round underneath has already moved on. */
type Reveal =
  | { kind: 'rating'; task: StudyRoundTask; verdict: 'vague' | 'unknown' }
  | { kind: 'choice'; task: StudyRoundTask; selected: StudyChoiceOption; options: StudyChoiceOption[] }
type Session = {
  /** Static round fields (id, mode, word ids…) from the latest server view. */
  base: StudyRoundView
  /** Optimistic progress; the server confirms it in the background. */
  progress: RoundProgress
  /** Words given a learning event in this session; their rating previews are no longer exact. */
  rated: ReadonlySet<string>
  undo: UndoEntry[]
  /** The server still holds undo history from before this page loaded. */
  serverCanUndo: boolean
  reveal: Reveal | null
}

const MAX_LOCAL_UNDO = 20

export function SyncedFlashcardRound({
  wordbookId,
  mode,
  scope,
  preferences,
  shortcuts,
  accent,
  onProgressCommitted,
  onStudyAhead,
  onClose,
}: SyncedFlashcardRoundProps) {
  const api = getWorkspaceApi()
  const sessionRef = useRef<Session | null>(null)
  const [session, setSessionState] = useState<Session | null>(null)
  const wordsRef = useRef(new Map<string, LearningQueueItem>())
  const previewsRef = useRef(new Map<string, StudyReviewPreview>())
  const syncerRef = useRef<StudyRoundSyncer | null>(null)
  const mountedRef = useRef(true)
  const progressCallbackRef = useRef(onProgressCommitted)
  progressCallbackRef.current = onProgressCommitted
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [resumeDecisionPending, setResumeDecisionPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [flipped, setFlipped] = useState(false)
  const [syncStatus, setSyncStatus] = useState<'idle' | 'pending' | 'offline'>('idle')
  const [optionsByTask, setOptionsByTask] = useState<ReadonlyMap<string, StudyChoiceOption[]>>(new Map())
  const optionRequests = useRef(new Set<string>())
  const [todayPlan, setTodayPlan] = useState<StudyDashboard['todayPlan'] | null>(null)
  const startedRef = useRef(false)

  // Synchronous mirror: rapid key presses must chain on the latest state, not the last render's.
  const setSession = useCallback((next: Session | null) => {
    sessionRef.current = next
    if (mountedRef.current) setSessionState(next)
  }, [])

  const rememberWords = useCallback((view: StudyRoundView) => {
    for (const word of view.words ?? []) wordsRef.current.set(word.id, word)
    if (view.currentWord) wordsRef.current.set(view.currentWord.id, view.currentWord)
    for (const [wordId, preview] of Object.entries(view.previews ?? {})) previewsRef.current.set(wordId, preview)
    const currentId = view.queue[0]?.wordId
    if (currentId && view.preview) previewsRef.current.set(currentId, view.preview)
  }, [])

  /** Replace local progress with the server's (conflict, server-side undo, rotate). */
  const adoptServerRound = useCallback((view: StudyRoundView, keepRated = true) => {
    rememberWords(view)
    const previous = sessionRef.current
    setSession({
      base: view,
      progress: progressOf(view),
      rated: keepRated && previous ? previous.rated : new Set(),
      undo: [],
      serverCanUndo: view.canUndo,
      reveal: null,
    })
    setFlipped(false)
  }, [rememberWords, setSession])

  const attachSyncer = useCallback((roundId: string) => {
    syncerRef.current?.dispose()
    if (!api) return
    const syncer = new StudyRoundSyncer(api, roundId, {
      onSynced: (result, pending) => {
        if (result.applied > 0) progressCallbackRef.current?.()
        const current = sessionRef.current
        if (!current || current.base.id !== roundId) return
        // Safety net: with nothing left to send, local and server rounds must match exactly.
        if (pending === 0 && result.round.revision === current.progress.revision) {
          const local = current.progress.queue.map((task) => task.id).join()
          const remote = result.round.queue.map((task) => task.id).join()
          if (local !== remote || result.round.completedWordIds.length !== current.progress.completedWordIds.length) {
            adoptServerRound(result.round)
          }
        }
        if (pending === 0 && sessionRef.current && !sessionRef.current.undo.length) {
          setSession({ ...sessionRef.current, serverCanUndo: result.round.canUndo })
        }
      },
      onRejected: (rejection) => {
        const current = sessionRef.current
        if (!current || current.base.id !== roundId || !mountedRef.current) return
        progressCallbackRef.current?.()
        if (rejection.kind === 'conflict' && rejection.round) {
          adoptServerRound(rejection.round)
          setError(rejection.dropped > 0
            ? `另一台设备刚刚更新了本轮进度，本机最近 ${rejection.dropped} 步操作未保存，已切换到最新题目。`
            : '另一台设备刚刚更新了本轮进度，已切换到最新题目。')
          return
        }
        setSession(null)
        setError('本轮进度已在另一台设备结束或过期，请重新打开学习。')
      },
      onStatus: (status) => {
        if (mountedRef.current) setSyncStatus(status)
      },
    })
    syncerRef.current = syncer
  }, [adoptServerRound, api, setSession])

  const start = useCallback(async () => {
    if (!api) {
      setError('未配置后端地址，无法同步学习进度。')
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    setTodayPlan(null)
    try {
      // Answers from a previous group (or an earlier visit) must land before the server picks words.
      // false with nothing pending means a conflict replaced the queue (already reported): go on.
      const previous = syncerRef.current
      if (previous && !(await previous.flushAll()) && previous.pending > 0) {
        if (mountedRef.current) setError('本组进度还没保存好，联网后再开始下一组。')
        return
      }
      // A resumed round must start from the server's state after every stored answer, never
      // underneath ops it has not applied yet (they would conflict with the next answer).
      if (!(await flushStoredStudyOutbox(api))) {
        if (mountedRef.current) setError('上次的学习进度还没保存好，联网后再开始。')
        return
      }
      const result = await api.startStudyRound(wordbookId, mode, scope)
      if (!mountedRef.current) return
      wordsRef.current = new Map()
      previewsRef.current = new Map()
      attachSyncer(result.round.id)
      let round = result.round
      const syncer = syncerRef.current
      if (syncer && syncer.pending > 0) {
        // Another tab queued answers for this round meanwhile: deliver them, then load the result.
        if (!(await syncer.flushAll()) && syncer.pending > 0) {
          if (mountedRef.current) setError('上次的学习进度还没保存好，联网后再开始。')
          return
        }
        round = await api.getStudyRound(round.id)
        if (!mountedRef.current) return
      }
      rememberWords(round)
      setSession({
        base: round,
        progress: progressOf(round),
        rated: new Set(),
        undo: [],
        serverCanUndo: round.canUndo,
        reveal: null,
      })
      setFlipped(false)
      setOptionsByTask(new Map())
      optionRequests.current = new Set()
      setResumeDecisionPending(result.resumed && round.queue.length > 0)
    } catch {
      if (mountedRef.current) setError('学习任务加载失败，请检查网络后重试。')
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [api, attachSyncer, mode, rememberWords, scope, setSession, wordbookId])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void start()
  }, [start])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // Closing the window must not wait on the network: hand the queue to a keepalive request.
      const syncer = syncerRef.current
      if (syncer) {
        syncer.flushOnExit()
        syncer.dispose()
      }
    }
  }, [])

  const progress = session?.progress
  const reveal = session?.reveal ?? null
  const task = progress?.queue[0]
  const current = task ? wordsRef.current.get(task.wordId) ?? null : null
  const shownTask = reveal?.task ?? task
  const shownWord = shownTask ? wordsRef.current.get(shownTask.wordId) ?? null : null
  const { pronounce, stop } = usePronounce(shownWord?.word ?? '', .85, accent)

  useEffect(() => {
    if (!reveal) setFlipped(false)
  }, [task?.id, reveal])

  // Meaning-choice distractors: load the card on screen and prefetch the next two.
  const meaningPreference = preferences.meaningPreference
  useEffect(() => {
    if (!api || !session || resumeDecisionPending) return
    const roundId = session.base.id
    const wanted = session.progress.queue.filter((queued) => queued.exercise === 'meaning-choice').slice(0, 3)
    for (const queued of wanted) {
      const key = `${queued.id}:${meaningPreference}`
      if (optionRequests.current.has(key)) continue
      optionRequests.current.add(key)
      void api.getStudyRoundTaskOptions(roundId, queued.id, meaningPreference, queued.wordId)
        .then((result) => {
          if (!mountedRef.current) return
          setOptionsByTask((previous) => new Map(previous).set(queued.id, result.options))
        })
        .catch(() => {
          optionRequests.current.delete(key)
          if (mountedRef.current && sessionRef.current?.progress.queue[0]?.id === queued.id) {
            setError('释义选项加载失败，请稍后重试。')
          }
        })
    }
  }, [api, meaningPreference, resumeDecisionPending, session])

  useEffect(() => {
    if (!preferences.autoPlayAudio || !current || reveal || resumeDecisionPending) return
    const timer = window.setTimeout(pronounce, 0)
    return () => {
      window.clearTimeout(timer)
      stop()
    }
    // Replay per card shown, not per re-render.
  }, [task?.id, preferences.autoPlayAudio, resumeDecisionPending, reveal === null])

  /**
   * `shownTaskId` is the card the button or key belonged to when it was rendered. A second click or
   * key press that lands before the next card is on screen targets a card the learner has not seen
   * yet and is ignored, as is any rating while an answered card's meaning is still shown.
   */
  const answer = useCallback((response: RoundResponse, shownTaskId?: string) => {
    const state = sessionRef.current
    const syncer = syncerRef.current
    if (!state || !syncer || busy || state.reveal) return
    const front = state.progress.queue[0]
    if (!front || (shownTaskId !== undefined && shownTaskId !== front.id)) return
    const retryTaskId = newUuid()
    const applied = applyLocalAnswer({ ...state.progress, exerciseTypes: state.base.exerciseTypes }, response, retryTaskId, new Date().toISOString())
    if (!applied) return
    const operationId = newUuid()
    const missed = response === 'vague' || response === 'unknown' || response === 'incorrect'
    syncer.enqueue({
      type: 'answer',
      taskId: front.id,
      response,
      operationId,
      revision: state.progress.revision,
      answeredAt: Date.now(),
      ...(missed ? { retryTaskId } : {}),
    })
    const rated = applied.recordsEvent ? new Set([...state.rated, front.wordId]) : state.rated
    let nextReveal: Reveal | null = null
    if (response === 'vague' || response === 'unknown') nextReveal = { kind: 'rating', task: front, verdict: response }
    setError('')
    setSession({
      ...state,
      progress: applied.next,
      rated,
      undo: [...state.undo, { before: state.progress, ratedBefore: state.rated, operationId }].slice(-MAX_LOCAL_UNDO),
      reveal: nextReveal,
    })
    if (nextReveal) setFlipped(true)
    if (applied.next.queue.length === 0) void syncer.flush()
  }, [busy, setSession])

  const chooseOption = useCallback((option: StudyChoiceOption, shownTaskId: string) => {
    const state = sessionRef.current
    const front = state?.progress.queue[0]
    if (!state || !front || state.reveal || front.exercise !== 'meaning-choice' || front.id !== shownTaskId) return
    const options = optionsByTask.get(front.id) ?? []
    answer(option.wordId === front.wordId ? 'correct' : 'incorrect', shownTaskId)
    const after = sessionRef.current
    if (after && after !== state) setSession({ ...after, reveal: { kind: 'choice', task: front, selected: option, options } })
  }, [answer, optionsByTask, setSession])

  const serverUndo = useCallback(async () => {
    const state = sessionRef.current
    if (!api || !state || busy) return
    setBusy(true)
    setError('')
    try {
      const syncer = syncerRef.current
      if (syncer && !(await syncer.flushAll())) {
        // Still queued: offline. Nothing queued: a conflict just replaced this round with another
        // device's progress (and said so); undoing now would take back that device's answer.
        if (syncer.pending > 0) setError('撤销暂未同步，请联网后重试。')
        return
      }
      const latest = sessionRef.current ?? state
      const updated = await api.undoStudyRound(latest.base.id, latest.progress.revision)
      adoptServerRound(updated)
      progressCallbackRef.current?.()
    } catch (caught) {
      if (caught instanceof WorkspaceApiError && caught.status === 409) {
        try {
          adoptServerRound(await api.getStudyRound(state.base.id))
          setError('另一台设备刚刚更新了本轮进度，已切换到最新题目。')
        } catch {
          setError('本轮进度已在另一台设备结束或过期，请重新打开学习。')
        }
      } else {
        setError('撤销暂未同步，请重试。')
      }
    } finally {
      setBusy(false)
    }
  }, [adoptServerRound, api, busy])

  /** Take back the latest answer: locally if it never left the browser, else as a queued undo. */
  const undo = useCallback(() => {
    const state = sessionRef.current
    const syncer = syncerRef.current
    if (!state || !syncer || busy) return
    const top = state.undo.at(-1)
    if (!top) {
      if (state.serverCanUndo) void serverUndo()
      return
    }
    let progressAfter: RoundProgress
    if (syncer.retract(top.operationId)) {
      progressAfter = top.before
    } else {
      syncer.enqueue({ type: 'undo', operationId: newUuid(), revision: state.progress.revision })
      progressAfter = { ...top.before, revision: state.progress.revision + 1 }
    }
    setError('')
    setSession({ ...state, progress: progressAfter, rated: top.ratedBefore, undo: state.undo.slice(0, -1), reveal: null })
    setFlipped(false)
  }, [busy, serverUndo, setSession])

  /** 标熟 while the answered card is still shown applies to that card, replacing its rating. */
  const markMastered = useCallback(() => {
    if (sessionRef.current?.reveal) undo()
    answer('mastered')
  }, [answer, undo])

  const nextCard = useCallback(() => {
    const state = sessionRef.current
    if (!state?.reveal) return
    setSession({ ...state, reveal: null })
    setFlipped(false)
  }, [setSession])

  const roundFinished = Boolean(session && session.base.wordIds.length > 0 && !session.reveal
    && (session.progress.queue.length === 0 || session.progress.completedAt))
  const allSynced = syncStatus === 'idle'
  // Nothing more is coming in this round: send the tail now instead of after the idle timer, so the
  // summary's "today's remaining" and the plan behind the window are up to date at once.
  useEffect(() => {
    if (!roundFinished) return
    const syncer = syncerRef.current
    if (syncer && syncer.pending > 0) void syncer.flush()
  }, [roundFinished, session?.progress.revision])
  useEffect(() => {
    if (!api || !roundFinished || !allSynced) return
    let active = true
    void api.getDashboard(wordbookId)
      .then((dashboard) => { if (active) setTodayPlan(dashboard.todayPlan) })
      .catch(() => { /* the summary still works without today's totals */ })
    return () => { active = false }
  }, [allSynced, api, roundFinished, session?.progress.revision, wordbookId])

  const rotateAndResume = useCallback(async () => {
    const state = sessionRef.current
    if (!api || !state || busy) return
    setBusy(true)
    setError('')
    try {
      const updated = await api.rotateStudyRound(state.base.id, state.progress.revision)
      adoptServerRound(updated)
      setResumeDecisionPending(false)
    } catch (caught) {
      if (caught instanceof WorkspaceApiError && caught.status === 409) {
        try {
          adoptServerRound(await api.getStudyRound(state.base.id))
          setError('另一台设备刚刚更新了本轮进度，已切换到最新题目。')
        } catch {
          setError('本轮进度已在另一台设备结束或过期，请重新打开学习。')
        }
        setResumeDecisionPending(false)
      } else {
        setError('暂时无法调整顺序，请重试或按原顺序继续。')
      }
    } finally {
      setBusy(false)
    }
  }, [adoptServerRound, api, busy])

  const canUndo = Boolean(session && (session.undo.length > 0 || session.serverCanUndo))
  const undoKey = Object.values(shortcuts).includes('z') ? null : 'z'
  const frontOptions = task ? optionsByTask.get(task.id) : undefined
  const shortcutBindings = useMemo(() => {
    if (resumeDecisionPending || busy) return []
    const undoBinding = undoKey && canUndo ? [{ key: undoKey, action: undo }] : []
    if (reveal) {
      return [
        { key: 'enter', action: nextCard },
        ...(undoKey ? [{ key: undoKey, action: undo }] : []),
        { key: shortcuts.pronounce, action: pronounce },
        { key: shortcuts.mastered, action: markMastered },
      ]
    }
    if (!task) return undoBinding
    if (task.exercise === 'meaning-choice') {
      return [
        ...undoBinding,
        ...(['1', '2', '3', '4', 'a', 'b', 'c', 'd'] as const).map((key) => ({
          key,
          action: () => {
            const index = meaningChoiceShortcutIndex(key)
            const option = index === null ? undefined : frontOptions?.[index]
            if (option) chooseOption(option, task.id)
          },
        })),
        { key: shortcuts.pronounce, action: pronounce },
        { key: shortcuts.mastered, action: markMastered },
      ]
    }
    return [
      ...undoBinding,
      { key: shortcuts.unknown, action: () => answer('unknown', task.id) },
      { key: shortcuts.vague, action: () => answer('vague', task.id) },
      { key: shortcuts.pronounce, action: pronounce },
      { key: shortcuts.known, action: () => answer('know', task.id) },
      { key: shortcuts.mastered, action: markMastered },
      { key: shortcuts.flip, action: () => setFlipped((value) => !value) },
    ]
  }, [answer, busy, canUndo, chooseOption, frontOptions, markMastered, nextCard, pronounce, resumeDecisionPending, reveal, shortcuts, task, undo, undoKey])
  useKeyboardShortcuts(shortcutBindings, Boolean(session) && !resumeDecisionPending)

  if (loading) {
    return <div className="synced-round-state" role="status"><span className="study-round-spinner" />正在同步学习进度…</div>
  }
  if (!session || !progress) {
    return <EmptyState title="无法载入学习任务" body={error || '学习服务暂不可用。'} action={<Button onClick={() => { void start() }}>重试</Button>} />
  }
  const base = session.base
  if (resumeDecisionPending) {
    const remaining = Math.max(0, base.wordIds.length - progress.completedWordIds.length)
    return <div className="study-resume-choice">
      <p className="marginal">跨设备学习进度</p>
      <h2>继续上次的 {remaining} 词？</h2>
      <p>任务顺序和已完成的练习都已保存。你可以原样继续，也可以把当前第一个词移到队尾，减少短时记忆干扰。</p>
      <small>上次更新：{new Date(base.updatedAt).toLocaleString('zh-CN')}</small>
      {error && <p className="study-round-error" role="alert">{error}</p>}
      <div>
        <Button disabled={busy} onClick={() => setResumeDecisionPending(false)}>按原顺序继续</Button>
        <Button variant="secondary" disabled={busy} onClick={() => { void rotateAndResume() }}>换个词开始</Button>
      </div>
    </div>
  }
  if (base.wordIds.length === 0) {
    const copy = emptyRoundCopy(base.scope, base.mode)
    const ahead = base.scope === 'standard' && onStudyAhead
    return <EmptyState title={copy.title} body={copy.body} action={ahead
      ? <span className="study-empty-actions"><Button onClick={onStudyAhead}>{scopeLabel('ahead', base.mode)}</Button><Button variant="secondary" onClick={onClose}>关闭窗口</Button></span>
      : <Button onClick={onClose}>关闭窗口</Button>} />
  }
  if (roundFinished) {
    const remainingNew = todayPlan ? Math.max(0, todayPlan.new.target - todayPlan.new.completed) : null
    const remainingReview = todayPlan ? Math.max(0, todayPlan.review.target - todayPlan.review.completed) : null
    const hasMore = base.scope === 'standard' && (base.mode === 'new' ? remainingNew : remainingReview)
    const mistakes: StudyRoundMistake[] = []
    for (const [verdict, ids] of [['unknown', progress.unknownWordIds], ['vague', progress.vagueWordIds]] as const) {
      for (const wordId of ids) {
        if (mistakes.some((item) => item.wordId === wordId)) continue
        const word = wordsRef.current.get(wordId)
        if (word) {
          mistakes.push({ wordId, word: word.word, verdict, ...shortMeaning(word) })
          continue
        }
        // Answered before this window was opened: the server's summary still names it.
        const known = base.mistakes.find((item) => item.wordId === wordId)
        if (known) mistakes.push({ ...known, verdict })
      }
    }
    return <div className="workspace-session-summary synced-round-summary">
      <p>{scopeLabel(base.scope, base.mode)} · 本组完成</p>
      <h2>已完成 <strong>{progress.completedWordIds.length}</strong> 词</h2>
      {progress.masteredWordIds.length > 0 && <p>{progress.masteredWordIds.length} 个词已标熟，不再自动复习（可在「词条管理」恢复）。</p>}
      {mistakes.length > 0 ? <section className="round-mistakes" aria-label="本组错词">
        <h3>本组错词 {mistakes.length}</h3>
        <ul>
          {mistakes.map((mistake) => <li key={mistake.wordId}>
            <strong>{mistake.word}</strong>
            <span>{mistake.pos ? `${mistake.pos} ` : ''}{mistake.definition ? <MeaningText text={mistake.definition} inline /> : null}</span>
            <em className={mistake.verdict}>{mistake.verdict === 'vague' ? '模糊' : '不认识'}</em>
          </li>)}
        </ul>
      </section> : <p>本组没有答错或模糊的词。</p>}
      <p className="round-remaining" aria-live="polite">
        {todayPlan
          ? `今天还剩：新词 ${remainingNew} 个 · 复习 ${remainingReview} 个`
          : syncStatus === 'offline' ? '网络恢复后会自动保存本组进度。' : '正在统计今天的剩余任务…'}
      </p>
      {error && <p className="study-round-error" role="alert">{error}</p>}
      <div>
        {hasMore ? <Button disabled={busy} onClick={() => { void start() }}>再来一组</Button> : null}
        {!hasMore && todayPlan && base.scope !== 'backlog' && (base.scope === 'ahead' || onStudyAhead)
          // Wait for this round's answers to land, or the ahead round could pick the same words again.
          // Already on the ahead scope, the window stays open: deal the next ahead group in place.
          ? <Button variant="secondary" disabled={busy || !allSynced} onClick={base.scope === 'ahead' ? () => { void start() } : onStudyAhead}>{scopeLabel('ahead', base.mode)}</Button>
          : null}
        {canUndo && <Button variant="secondary" disabled={busy} onClick={undo}>撤销上一题{undoKey ? '（Z）' : ''}</Button>}
        <Button variant="secondary" onClick={onClose}>关闭窗口</Button>
      </div>
    </div>
  }
  if (!shownTask || !shownWord) {
    return <EmptyState title="当前词条不可用" body="词条可能已在另一台设备被删除，请关闭后重新开始。" action={<Button onClick={onClose}>关闭窗口</Button>} />
  }

  const completedCount = progress.completedWordIds.length
  const taskLabel = shownTask.exercise === 'self-rating' ? '回忆判断' : '看词选义'
  const preview = session.rated.has(shownTask.wordId) ? undefined : previewsRef.current.get(shownTask.wordId)
  const ratedToday = Boolean(preview?.alreadyRatedToday)
  const choiceReveal = reveal?.kind === 'choice' ? reveal : null
  const options = choiceReveal ? choiceReveal.options : frontOptions ?? []
  const selectedOption = choiceReveal?.selected ?? null
  const correctOption = options.find((option) => option.wordId === shownTask.wordId)
  const selectedCorrect = selectedOption?.wordId === shownTask.wordId
  const undoHint = undoKey ? <b aria-hidden="true">Z</b> : null
  return <>
    <div className="workspace-study-progress synced-round-progress">
      <span>{scopeLabel(scope, mode)} · {taskLabel}</span>
      <span className="synced-round-progress-end">
        {syncStatus === 'offline' && <span className="study-sync-offline" role="status">离线中，进度已存在本机</span>}
        <button type="button" className="study-undo" disabled={busy || !canUndo} onClick={undo}>
          撤销{undoHint}
        </button>
        <strong>已完成 {completedCount} / {base.wordIds.length} 词</strong>
      </span>
    </div>
    {error && <p className="study-round-error" role="alert">{error}</p>}
    {shownTask.exercise === 'self-rating' ? <>
      <Flashcard
        key={shownTask.id}
        item={shownWord}
        flipped={flipped}
        onFlip={() => {
          if (!reveal) setFlipped((value) => !value)
        }}
        onMastered={markMastered}
        preferences={preferences}
        accent={accent}
      />
      {reveal?.kind === 'rating' ? <div className={`study-actions study-reveal ${reveal.verdict}`}>
        <button className="study-reveal-undo" type="button" onClick={undo}>
          <span>记错了</span><small>{reveal.verdict === 'vague' ? '已记为模糊' : '已记为不认识'}</small>{undoHint}
        </button>
        <button className="study-reveal-next" type="button" onClick={nextCard}>
          <span>下一词</span><b aria-hidden="true">Enter</b>
        </button>
      </div> : <div className="study-actions study-verdicts three-way">
        <button className="study-verdict unknown" type="button" disabled={busy} onClick={() => answer('unknown', task?.id ?? '')}><span>不认识</span><small className="study-verdict-due">{previewFor(preview, 'unknown')}</small><b aria-hidden="true">{shortcutLabel(shortcuts.unknown)}</b><i aria-hidden="true" /></button>
        <button className="study-verdict vague" type="button" disabled={busy} onClick={() => answer('vague', task?.id ?? '')}><span>模糊</span><small className="study-verdict-due">{previewFor(preview, 'vague')}</small><b aria-hidden="true">{shortcutLabel(shortcuts.vague)}</b><i aria-hidden="true" /></button>
        <button className="study-verdict known" type="button" disabled={busy} onClick={() => answer('know', task?.id ?? '')}><span>认识</span><small className="study-verdict-due">{previewFor(preview, 'know')}</small><b aria-hidden="true">{shortcutLabel(shortcuts.known)}</b><i aria-hidden="true" /></button>
        {!flipped && <button className="study-flip" type="button" disabled={busy} onClick={() => setFlipped(true)}>翻面</button>}
        {ratedToday && <p className="study-next-review-hint">今天已经评过这个词，本次只完成练习，复习时间不变。</p>}
      </div>}
      <ShortcutHint shortcuts={reveal ? [
        { keys: 'Enter', action: '下一词' },
        ...(undoKey ? [{ keys: 'Z', action: '记错了' }] : []),
        { keys: shortcutLabel(shortcuts.pronounce), action: '发音' },
        { keys: shortcutLabel(shortcuts.mastered), action: '标熟' },
      ] : [
        { keys: shortcutLabel(shortcuts.unknown), action: '不认识' },
        { keys: shortcutLabel(shortcuts.vague), action: '模糊' },
        { keys: shortcutLabel(shortcuts.known), action: '认识' },
        { keys: shortcutLabel(shortcuts.pronounce), action: '发音' },
        { keys: shortcutLabel(shortcuts.mastered), action: '标熟' },
        { keys: shortcutLabel(shortcuts.flip), action: '翻面' },
        ...(undoKey ? [{ keys: 'Z', action: '撤销' }] : []),
      ]} />
    </> : <div className="meaning-choice-stage">
      <header>
        <p className="marginal">选择最符合的释义</p>
        <h2>{shownWord.word}</h2>
        {preferences.showPhonetic && shownWord.phonetic && <span>{shownWord.phonetic}</span>}
        <div className="meaning-choice-tools">
          <button type="button" onClick={pronounce}>播放发音</button>
          <button type="button" disabled={busy} onClick={markMastered}>标熟</button>
        </div>
      </header>
      {!choiceReveal && !frontOptions ? <div className="synced-round-state" role="status">正在准备相近词干扰项…</div> : options.length ? (
        <div className="meaning-choice-options" role="group" aria-label={`${shownWord.word} 的释义选项`}>
          {options.map((option, index) => {
            const chosen = selectedOption?.wordId === option.wordId
            const correct = option.wordId === shownTask.wordId
            const feedbackClass = selectedOption
              ? correct ? ' correct' : chosen ? ' incorrect' : ' subdued'
              : ''
            return <button
              type="button"
              key={`${option.wordId}-${index}`}
              className={`${chosen ? 'selected' : ''}${feedbackClass}`}
              disabled={Boolean(selectedOption) || busy}
              onClick={() => chooseOption(option, task?.id ?? '')}
            >
              <b>{String.fromCharCode(65 + index)}</b>
              <span><strong>{option.pos}</strong>{singleLineGloss(option.definition)}</span>
              {selectedOption && <small>释义来源：{option.word}</small>}
            </button>
          })}
        </div>
      ) : <div className="meaning-choice-unavailable">
        <p>这个词还没有足够的可用释义，无法生成选择题。</p>
        <Button disabled={busy} onClick={() => answer('correct', task?.id ?? '')}>跳过本题并保留进度</Button>
      </div>}
      {selectedOption && <div className={`meaning-choice-feedback ${selectedCorrect ? 'correct' : 'incorrect'}`}>
        <strong>{selectedCorrect ? '选择正确' : '选择错误'}</strong>
        <span>{selectedCorrect ? '已找到对应释义。' : `正确释义来自 ${correctOption?.word ?? shownWord.word}。隔 3–5 个词后会再考一次。`}</span>
        <Button onClick={nextCard}>下一词（Enter）</Button>
      </div>}
      <ShortcutHint shortcuts={selectedOption ? [
        { keys: 'Enter', action: '下一词' },
        ...(undoKey ? [{ keys: 'Z', action: '改选' }] : []),
        { keys: shortcutLabel(shortcuts.pronounce), action: '发音' },
        { keys: shortcutLabel(shortcuts.mastered), action: '标熟' },
      ] : [
        { keys: 'A–D / 1–4', action: '选择释义' },
        { keys: shortcutLabel(shortcuts.pronounce), action: '发音' },
        { keys: shortcutLabel(shortcuts.mastered), action: '标熟' },
      ]} />
    </div>}
  </>
}
