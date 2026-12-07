import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../../components/ui/Button'
import { EmptyState } from '../../components/ui/EmptyState'
import { Flashcard } from '../../components/word/Flashcard'
import { ShortcutHint } from '../../components/word/ShortcutHint'
import type { EnglishAccent } from '../../data/pronunciationPreferences'
import { localLearningDay } from '../../data/reviewSchedule'
import type { FlashcardDisplayPreferences } from '../../data/studyPreferences'
import { shortcutLabel, type StudyShortcutPreferences } from '../../data/studyShortcuts'
import {
  WorkspaceApiError,
  getWorkspaceApi,
  type LearningVerdict,
  type StudyChoiceOption,
  type StudyDashboard,
  type StudyReviewPreview,
  type StudyRoundView,
  type StudyRoundMode,
  type StudyRoundScope,
} from '../../data/workspaceApi'
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts'
import { usePronounce } from '../../hooks/usePronounce'
import { meaningChoiceShortcutIndex } from '../../lib/keyboard'

type SyncedFlashcardRoundProps = {
  wordbookId: string
  mode: StudyRoundMode
  scope: StudyRoundScope
  preferences: FlashcardDisplayPreferences
  shortcuts: StudyShortcutPreferences
  accent: EnglishAccent
  onProgressCommitted?: () => void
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

export function SyncedFlashcardRound({
  wordbookId,
  mode,
  scope,
  preferences,
  shortcuts,
  accent,
  onProgressCommitted,
  onClose,
}: SyncedFlashcardRoundProps) {
  const api = getWorkspaceApi()
  const [round, setRound] = useState<StudyRoundView | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [resumeDecisionPending, setResumeDecisionPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const [flipped, setFlipped] = useState(false)
  const [pendingVerdict, setPendingVerdict] = useState<Exclude<LearningVerdict, 'know'> | null>(null)
  const [options, setOptions] = useState<StudyChoiceOption[]>([])
  const [optionsLoading, setOptionsLoading] = useState(false)
  const [selectedOption, setSelectedOption] = useState<StudyChoiceOption | null>(null)
  const [todayPlan, setTodayPlan] = useState<StudyDashboard['todayPlan'] | null>(null)
  const startedRef = useRef(false)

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
      const result = await api.startStudyRound(wordbookId, mode, scope)
      setRound(result.round)
      setResumeDecisionPending(result.resumed && result.round.queue.length > 0)
    } catch {
      setError('学习任务加载失败，请检查网络后重试。')
    } finally {
      setLoading(false)
    }
  }, [api, mode, scope, wordbookId])

  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void start()
  }, [start])

  const task = round?.queue[0]
  const current = round?.currentWord ?? null
  const { pronounce, stop } = usePronounce(current?.word ?? '', .85, accent)

  useEffect(() => {
    setFlipped(false)
    setPendingVerdict(null)
    setSelectedOption(null)
    setOptions([])
    setError('')
  }, [task?.id])

  useEffect(() => {
    if (!api || !round || !task || task.exercise !== 'meaning-choice' || resumeDecisionPending) return
    let active = true
    setOptionsLoading(true)
    void api.getStudyRoundTaskOptions(round.id, task.id, preferences.meaningPreference)
      .then((result) => {
        if (active) setOptions(result.options)
      })
      .catch(() => {
        if (active) setError('释义选项加载失败，请稍后重试。')
      })
      .finally(() => {
        if (active) setOptionsLoading(false)
      })
    return () => {
      active = false
    }
  }, [api, preferences.meaningPreference, resumeDecisionPending, round?.id, task?.exercise, task?.id])

  useEffect(() => {
    if (!preferences.autoPlayAudio || !current || resumeDecisionPending) return
    const timer = window.setTimeout(pronounce, 0)
    return () => {
      window.clearTimeout(timer)
      stop()
    }
  }, [current?.id, preferences.autoPlayAudio, pronounce, resumeDecisionPending, stop])

  const refreshAfterConflict = useCallback(async (roundId: string) => {
    if (!api) return
    try {
      const latest = await api.getStudyRound(roundId)
      setRound(latest)
      onProgressCommitted?.()
      setError('另一台设备刚刚更新了本轮进度，已切换到最新题目。')
    } catch {
      setError('本轮进度已在另一台设备结束或过期，请重新打开学习。')
    }
  }, [api, onProgressCommitted])

  const commit = useCallback(async (response: LearningVerdict | 'correct' | 'incorrect' | 'mastered') => {
    if (!api || !round || !task || busy) return
    setBusy(true)
    setError('')
    try {
      const updated = await api.answerStudyRound(round.id, {
        taskId: task.id,
        response,
        operationId: crypto.randomUUID(),
        revision: round.revision,
      })
      setRound(updated)
      onProgressCommitted?.()
    } catch (caught) {
      if (caught instanceof WorkspaceApiError && caught.status === 409) {
        await refreshAfterConflict(round.id)
      } else {
        setError('答案暂未同步，当前题目会保留，请重试。')
      }
    } finally {
      setBusy(false)
    }
  }, [api, busy, onProgressCommitted, refreshAfterConflict, round, task])

  // A 不认识/模糊 verdict or a picked option is only local until 继续 sends it. Undoing then just
  // takes that choice back; it must not reach the server and retract the previous card's answer.
  const localChoicePending = Boolean(pendingVerdict || selectedOption)
  const canUndo = localChoicePending || Boolean(round?.canUndo)
  const undo = useCallback(async () => {
    if (busy) return
    if (localChoicePending) {
      setPendingVerdict(null)
      setSelectedOption(null)
      setFlipped(false)
      return
    }
    if (!api || !round || !round.canUndo) return
    setBusy(true)
    setError('')
    try {
      const updated = await api.undoStudyRound(round.id, round.revision)
      setRound(updated)
      setPendingVerdict(null)
      setSelectedOption(null)
      setFlipped(false)
      onProgressCommitted?.()
    } catch (caught) {
      if (caught instanceof WorkspaceApiError && caught.status === 409) {
        await refreshAfterConflict(round.id)
      } else {
        setError('撤销暂未同步，请重试。')
      }
    } finally {
      setBusy(false)
    }
  }, [api, busy, localChoicePending, onProgressCommitted, refreshAfterConflict, round])

  const roundFinished = Boolean(round && round.wordIds.length > 0 && (round.queue.length === 0 || round.completedAt))
  useEffect(() => {
    if (!api || !roundFinished) return
    let active = true
    void api.getDashboard(wordbookId)
      .then((dashboard) => { if (active) setTodayPlan(dashboard.todayPlan) })
      .catch(() => { /* the summary still works without today's totals */ })
    return () => { active = false }
  }, [api, roundFinished, round?.revision, wordbookId])

  const rotateAndResume = useCallback(async () => {
    if (!api || !round || busy) return
    setBusy(true)
    setError('')
    try {
      const updated = await api.rotateStudyRound(round.id, round.revision)
      setRound(updated)
      setResumeDecisionPending(false)
    } catch (caught) {
      if (caught instanceof WorkspaceApiError && caught.status === 409) {
        await refreshAfterConflict(round.id)
        setResumeDecisionPending(false)
      } else {
        setError('暂时无法调整顺序，请重试或按原顺序继续。')
      }
    } finally {
      setBusy(false)
    }
  }, [api, busy, refreshAfterConflict, round])

  const showUncertainAnswer = useCallback((verdict: 'vague' | 'unknown') => {
    if (busy || pendingVerdict) return
    setPendingVerdict(verdict)
    setFlipped(true)
  }, [busy, pendingVerdict])

  const continueFeedback = useCallback(() => {
    if (pendingVerdict) {
      void commit(pendingVerdict)
      return
    }
    if (selectedOption && task) {
      void commit(selectedOption.wordId === task.wordId ? 'correct' : 'incorrect')
    }
  }, [commit, pendingVerdict, selectedOption, task])

  const chooseOption = useCallback((index: number) => {
    if (busy || selectedOption || task?.exercise !== 'meaning-choice') return
    const option = options[index]
    if (option) setSelectedOption(option)
  }, [busy, options, selectedOption, task?.exercise])

  const undoKey = Object.values(shortcuts).includes('z') ? null : 'z'
  const shortcutBindings = useMemo(() => {
    if (resumeDecisionPending || busy) return []
    const undoBinding = undoKey && canUndo ? [{ key: undoKey, action: () => { void undo() } }] : []
    if (!task) return undoBinding
    const continueReady = Boolean(pendingVerdict || selectedOption)
    if (continueReady) {
      return [
        ...undoBinding,
        { key: 'enter', action: continueFeedback },
        { key: shortcuts.pronounce, action: pronounce },
        { key: shortcuts.mastered, action: () => { void commit('mastered') } },
      ]
    }
    if (task.exercise === 'meaning-choice') {
      return [
        ...undoBinding,
        ...(['1', '2', '3', '4', 'a', 'b', 'c', 'd'] as const).map((key) => ({
          key,
          action: () => {
            const index = meaningChoiceShortcutIndex(key)
            if (index !== null) chooseOption(index)
          },
        })),
        { key: shortcuts.pronounce, action: pronounce },
        { key: shortcuts.mastered, action: () => { void commit('mastered') } },
      ]
    }
    return [
      ...undoBinding,
      { key: shortcuts.unknown, action: () => showUncertainAnswer('unknown') },
      { key: shortcuts.vague, action: () => showUncertainAnswer('vague') },
      { key: shortcuts.pronounce, action: pronounce },
      { key: shortcuts.known, action: () => { void commit('know') } },
      { key: shortcuts.mastered, action: () => { void commit('mastered') } },
      { key: shortcuts.flip, action: () => setFlipped((value) => !value) },
    ]
  }, [busy, chooseOption, commit, continueFeedback, pendingVerdict, pronounce, resumeDecisionPending, canUndo, selectedOption, shortcuts, showUncertainAnswer, task, undo, undoKey])
  useKeyboardShortcuts(shortcutBindings, Boolean(round) && !resumeDecisionPending)

  if (loading) {
    return <div className="synced-round-state" role="status"><span className="study-round-spinner" />正在同步学习进度…</div>
  }
  if (!round) {
    return <EmptyState title="无法载入学习任务" body={error || '学习服务暂不可用。'} action={<Button onClick={() => { startedRef.current = false; void start() }}>重试</Button>} />
  }
  if (resumeDecisionPending) {
    const remaining = Math.max(0, round.wordIds.length - round.completedWordIds.length)
    return <div className="study-resume-choice">
      <p className="marginal">跨设备学习进度</p>
      <h2>继续上次的 {remaining} 词？</h2>
      <p>任务顺序和已完成的练习都已保存。你可以原样继续，也可以把当前第一个词移到队尾，减少短时记忆干扰。</p>
      <small>上次更新：{new Date(round.updatedAt).toLocaleString('zh-CN')}</small>
      {error && <p className="study-round-error" role="alert">{error}</p>}
      <div>
        <Button disabled={busy} onClick={() => setResumeDecisionPending(false)}>按原顺序继续</Button>
        <Button variant="secondary" disabled={busy} onClick={() => { void rotateAndResume() }}>换个词开始</Button>
      </div>
    </div>
  }
  if (round.wordIds.length === 0) {
    const copy = emptyRoundCopy(round.scope, round.mode)
    return <EmptyState title={copy.title} body={copy.body} action={<Button onClick={onClose}>关闭窗口</Button>} />
  }
  if (round.queue.length === 0 || round.completedAt) {
    const remainingNew = todayPlan ? Math.max(0, todayPlan.new.target - todayPlan.new.completed) : null
    const remainingReview = todayPlan ? Math.max(0, todayPlan.review.target - todayPlan.review.completed) : null
    const hasMore = round.scope === 'standard' && (round.mode === 'new' ? remainingNew : remainingReview)
    return <div className="workspace-session-summary synced-round-summary">
      <p>{scopeLabel(round.scope, round.mode)} · 本组完成</p>
      <h2>已完成 <strong>{round.completedWordIds.length}</strong> 词</h2>
      {round.masteredWordIds.length > 0 && <p>{round.masteredWordIds.length} 个词已标熟，不再自动复习（可在「词条管理」恢复）。</p>}
      {round.mistakes.length > 0 ? <section className="round-mistakes" aria-label="本组错词">
        <h3>本组错词 {round.mistakes.length}</h3>
        <ul>
          {round.mistakes.map((mistake) => <li key={mistake.wordId}>
            <strong>{mistake.word}</strong>
            <span>{mistake.pos ? `${mistake.pos} ` : ''}{mistake.definition ?? ''}</span>
            <em className={mistake.verdict}>{mistake.verdict === 'vague' ? '模糊' : '不认识'}</em>
          </li>)}
        </ul>
      </section> : <p>本组没有答错或模糊的词。</p>}
      <p className="round-remaining" aria-live="polite">
        {todayPlan
          ? `今天还剩：新词 ${remainingNew} 个 · 复习 ${remainingReview} 个`
          : '正在统计今天的剩余任务…'}
      </p>
      {error && <p className="study-round-error" role="alert">{error}</p>}
      <div>
        {hasMore ? <Button disabled={busy} onClick={() => { void start() }}>再来一组</Button> : null}
        {round.canUndo && <Button variant="secondary" disabled={busy} onClick={() => { void undo() }}>撤销上一题{undoKey ? '（Z）' : ''}</Button>}
        <Button variant="secondary" onClick={onClose}>关闭窗口</Button>
      </div>
    </div>
  }
  if (!task || !current) {
    return <EmptyState title="当前词条不可用" body="词条可能已在另一台设备被删除，请关闭后重新开始。" action={<Button onClick={onClose}>关闭窗口</Button>} />
  }

  const completedCount = round.completedWordIds.length
  const taskLabel = task.exercise === 'self-rating' ? '回忆判断' : '看词选义'
  const correctOption = options.find((option) => option.wordId === task.wordId)
  const selectedCorrect = selectedOption?.wordId === task.wordId

  const preview = round.preview
  const ratedToday = Boolean(preview?.alreadyRatedToday)
  return <>
    <div className="workspace-study-progress synced-round-progress">
      <span>{scopeLabel(scope, mode)} · {taskLabel}</span>
      <span className="synced-round-progress-end">
        <button type="button" className="study-undo" disabled={busy || !canUndo} onClick={() => { void undo() }}>
          撤销{undoKey ? <b aria-hidden="true">Z</b> : null}
        </button>
        <strong>已完成 {completedCount} / {round.wordIds.length} 词</strong>
      </span>
    </div>
    {error && <p className="study-round-error" role="alert">{error}</p>}
    {task.exercise === 'self-rating' ? <>
      <Flashcard
        item={current}
        flipped={flipped}
        onFlip={() => {
          if (!pendingVerdict) setFlipped((value) => !value)
        }}
        onMastered={() => { void commit('mastered') }}
        preferences={preferences}
        accent={accent}
      />
      {pendingVerdict ? <div className={`study-answer-feedback ${pendingVerdict}`}>
        <strong>{pendingVerdict === 'vague' ? '已记为模糊' : '已记为不认识'}</strong>
        <span>{ratedToday
          ? '今天已经评过这个词，复习时间不再变动；隔 3–5 个词后再问一次。'
          : `下次复习：${previewFor(preview, pendingVerdict) || '稍后'}；本组里隔 3–5 个词后再问一次。`}</span>
        <Button disabled={busy} onClick={continueFeedback}>{busy ? '同步中…' : '继续（Enter）'}</Button>
      </div> : <div className="study-actions study-verdicts three-way">
        <button className="study-verdict unknown" type="button" disabled={busy} onClick={() => showUncertainAnswer('unknown')}><span>不认识</span><small className="study-verdict-due">{previewFor(preview, 'unknown')}</small><b aria-hidden="true">{shortcutLabel(shortcuts.unknown)}</b><i aria-hidden="true" /></button>
        <button className="study-verdict vague" type="button" disabled={busy} onClick={() => showUncertainAnswer('vague')}><span>模糊</span><small className="study-verdict-due">{previewFor(preview, 'vague')}</small><b aria-hidden="true">{shortcutLabel(shortcuts.vague)}</b><i aria-hidden="true" /></button>
        <button className="study-verdict known" type="button" disabled={busy} onClick={() => { void commit('know') }}><span>{busy ? '同步中…' : '认识'}</span><small className="study-verdict-due">{previewFor(preview, 'know')}</small><b aria-hidden="true">{shortcutLabel(shortcuts.known)}</b><i aria-hidden="true" /></button>
        {!flipped && <button className="study-flip" type="button" disabled={busy} onClick={() => setFlipped(true)}>翻面</button>}
        {ratedToday && <p className="study-next-review-hint">今天已经评过这个词，本次只完成练习，复习时间不变。</p>}
      </div>}
      <ShortcutHint shortcuts={pendingVerdict ? [
        { keys: 'Enter', action: '继续' },
        { keys: shortcutLabel(shortcuts.pronounce), action: '发音' },
        { keys: shortcutLabel(shortcuts.mastered), action: '标熟' },
        ...(undoKey ? [{ keys: 'Z', action: '改选' }] : []),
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
        <h2>{current.word}</h2>
        {preferences.showPhonetic && current.phonetic && <span>{current.phonetic}</span>}
        <div className="meaning-choice-tools">
          <button type="button" onClick={pronounce}>播放发音</button>
          <button type="button" disabled={busy || Boolean(selectedOption)} onClick={() => { void commit('mastered') }}>标熟</button>
        </div>
      </header>
      {optionsLoading ? <div className="synced-round-state" role="status">正在准备相近词干扰项…</div> : options.length ? (
        <div className="meaning-choice-options" role="group" aria-label={`${current.word} 的释义选项`}>
          {options.map((option, index) => {
            const chosen = selectedOption?.wordId === option.wordId
            const correct = option.wordId === task.wordId
            const feedbackClass = selectedOption
              ? correct ? ' correct' : chosen ? ' incorrect' : ' subdued'
              : ''
            return <button
              type="button"
              key={`${option.wordId}-${index}`}
              className={`${chosen ? 'selected' : ''}${feedbackClass}`}
              disabled={Boolean(selectedOption) || busy}
              onClick={() => setSelectedOption(option)}
            >
              <b>{String.fromCharCode(65 + index)}</b>
              <span><strong>{option.pos}</strong>{option.definition}</span>
              {selectedOption && <small>释义来源：{option.word}</small>}
            </button>
          })}
        </div>
      ) : <div className="meaning-choice-unavailable">
        <p>这个词还没有足够的可用释义，无法生成选择题。</p>
        <Button disabled={busy} onClick={() => { void commit('correct') }}>跳过本题并保留进度</Button>
      </div>}
      {selectedOption && <div className={`meaning-choice-feedback ${selectedCorrect ? 'correct' : 'incorrect'}`}>
        <strong>{selectedCorrect ? '选择正确' : '选择错误'}</strong>
        <span>{selectedCorrect ? '已找到对应释义。' : `正确释义来自 ${correctOption?.word ?? current.word}。隔 3–5 个词后会再考一次。`}</span>
        <Button disabled={busy} onClick={continueFeedback}>{busy ? '同步中…' : '继续（Enter）'}</Button>
      </div>}
      <ShortcutHint shortcuts={selectedOption ? [
        { keys: 'Enter', action: '继续' },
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
