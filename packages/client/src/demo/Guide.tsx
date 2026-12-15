import React, { useId } from 'react';
import { ArrowRight, Loader2 } from 'lucide-react';
import { Sheet } from '../app/ui.js';
import { href } from '../app/router.js';
import { demoScenarios, MiniGlyph, useDemoStart, type DemoMode, type DemoScenario } from './DemoOnboarding.js';

/**
 * Per-step copy. `cta` names stay distinct from the home buttons' exact accessible names.
 * `does` is a thunk so no JSX is created at module level (keeps the module droppable in production).
 */
const STEPS: Record<DemoMode, { cta: string; does: () => React.ReactNode; insight: string; memoryLink?: boolean }> = {
  orchestrate: {
    cta: '지휘 체험하기',
    does: () => <>GPT가 일을 나누면 <b>작업 열기</b>에서 허용하거나 거부해 보세요. 결정에 따라 최종 보고가 달라집니다.</>,
    insight: '위임된 작업은 승인 전까지 멈춰 있고, 새로고침해도 같은 승인 요청으로 이어집니다. 거부하면 성공 보고를 만들지 않습니다.',
  },
  debate: {
    cta: '토론 체험하기',
    does: () => <>세 AI가 서로 다른 관점으로 주장과 반론을 주고받습니다. 진행 중에 <b>중지</b>해도 됩니다.</>,
    insight: '응답이 이어지는 중에 중지하거나 새로고침해도 대화 상태가 깨지지 않고 복원됩니다.',
  },
  direct: {
    cta: '기억 체험하기',
    does: () => (
      <>
        먼저 시작해 규칙 없는 시간표를 보세요. 이어서 <b>기억</b>에서 ‘평일 오전 9시부터 11시까지는 집중 시간’ 항목을{' '}
        <b>승인</b>하고, 이 가이드에서 다시 시작하면 09:00–11:00이 기획서 작성으로 바뀝니다.
      </>
    ),
    insight: '준비된 집중 시간 규칙을 승인하면 그다음 일정 예시에 반영됩니다.',
    memoryLink: true,
  },
};

/** 1-minute walkthrough. Launching a scenario uses the same guarded start as the home cards. */
export function Guide({ onClose }: { onClose: () => void }) {
  const { busy, start } = useDemoStart();
  const uid = useId();

  async function launch(scenario: DemoScenario) {
    if (busy) return;
    await start(scenario);
    onClose();
  }

  return (
    <Sheet title="체험 가이드" onClose={onClose}>
      <p className="gd-lead">1분이면 둘러볼 수 있어요. 시나리오 하나를 골라 직접 결정해 보세요.</p>

      <ol className="gd-steps">
        {demoScenarios().map((s, i) => {
          const step = STEPS[s.mode];
          const loading = busy === s.id;
          return (
            <li key={s.id} className="gd-step">
              <span className="gd-num" aria-hidden="true">{i + 1}</span>
              <div className="min-w-0">
                <div className="gd-head">
                  <h3 id={`${uid}-t-${s.id}`} className="gd-title">{s.title}</h3>
                  <MiniGlyph mode={s.mode} />
                </div>
                <p className="gd-text">{step.does()}</p>
                <p className="gd-insight"><span className="gd-insight-tag">기술 포인트</span>{step.insight}</p>
                <div className="gd-actions">
                  <button type="button" className="btn btn-sm btn-secondary" aria-describedby={`${uid}-t-${s.id}`}
                    aria-busy={loading} disabled={busy !== null} onClick={() => void launch(s)}>
                    {step.cta}
                    {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />}
                  </button>
                  {step.memoryLink && <a href={href({ name: 'memory' })} className="gd-link" onClick={onClose}>기억 열기</a>}
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      <div className="gd-note">
        <p>실제 AI나 파일에 연결하지 않아요. 답변은 미리 준비된 예시입니다.</p>
        <p>민감한 내용은 입력하지 마세요. 이 브라우저의 체험 기록은 상단 <b>데모 초기화</b>에서 지울 수 있어요.</p>
      </div>
      <a href={href({ name: 'rooms' })} className="gd-link gd-home" onClick={onClose}>처음 화면으로</a>
    </Sheet>
  );
}
