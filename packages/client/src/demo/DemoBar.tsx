import React, { useState, useSyncExternalStore } from 'react';
import { Compass, RotateCcw } from 'lucide-react';
import { ConfirmDialog } from '../components/Common/ConfirmDialog.js';
import { Logo } from '../components/Common/Logo.js';
import { isDemoStorageVolatile, subscribeDemoStorage } from './storage.js';
import { resetDemo } from './reset.js';
import { Guide } from './Guide.js';
// ?inline keeps the guide styles inside this module, so non-demo builds tree-shake them away.
import guideCss from './guide.css?inline';
import './demo.css';

export const IS_DEMO = import.meta.env.MODE === 'demo';

/** Compact, always-visible demo indicator with the guide and a confirmed reset. Render only when IS_DEMO. */
export function DemoBar() {
  const volatile = useSyncExternalStore(subscribeDemoStorage, isDemoStorageVolatile);
  const [confirming, setConfirming] = useState(false);
  const [guiding, setGuiding] = useState(false);
  return (
    <div role="region" aria-label="체험 모드" className="dm-bar shrink-0 pt-[env(safe-area-inset-top)]">
      <style>{guideCss}</style>
      <div className="flex h-10 items-center gap-2.5 pl-4 pr-2 md:pl-6 md:pr-4">
        <Logo className="h-4 w-4 shrink-0 text-accent" />
        <p className="min-w-0 flex-1 truncate text-[12.5px] text-fg-2">
          <span className="font-semibold text-fg">체험 모드</span>
          <span className="mx-2 text-fg-3" aria-hidden="true">·</span>
          <span className="sm:hidden">{volatile ? '임시 저장' : '시뮬레이션'}</span>
          <span className="hidden sm:inline">실제 AI에 연결하지 않는 시뮬레이션입니다.{!volatile && ' 기록은 이 기기에만 저장됩니다.'}</span>
        </p>
        <div className="flex shrink-0 items-center gap-0.5">
          <button type="button" className="dm-bar-guide" aria-haspopup="dialog" title="체험 가이드" onClick={() => setGuiding(true)}>
            <Compass className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">체험 가이드</span>
          </button>
          <button type="button" className="dm-bar-reset" onClick={() => setConfirming(true)}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />데모 초기화
          </button>
        </div>
      </div>
      {volatile && <p role="status" className="px-4 pb-2 text-xs text-fg-2">브라우저 저장소를 사용할 수 없어 새로고침하면 기록이 사라질 수 있어요.</p>}
      {guiding && <Guide onClose={() => setGuiding(false)} />}
      <ConfirmDialog
        open={confirming}
        title="데모를 초기화할까요?"
        description="이 기기에 저장된 체험용 대화, 작업, 기억이 모두 지워지고 처음 화면으로 돌아갑니다."
        confirmLabel="초기화"
        onConfirm={() => { setConfirming(false); resetDemo(); }}
        onClose={() => setConfirming(false)}
      />
    </div>
  );
}
