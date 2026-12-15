# 검증 재현 절차

CI 기준 Node.js 22, 저장소 루트에서 실행한다. 의존성과 Chromium 다운로드에는 인터넷이 필요하다. 기존 데모 미리보기가 4173 포트를 사용 중이면 먼저 종료한다.

```sh
npm ci
npm audit --audit-level=high
npm run lint
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:e2e
npm run build:demo
npm run test:demo
npm run build:offline
npm run test:exports
```

| 대상 | 확인할 내용 |
| --- | --- |
| Vitest | 서버 위임·복구, 기억 처리와 에이전트 브리지 회귀 |
| 기본 Playwright | 일반 앱의 사용자 흐름과 [복구 시나리오](../../e2e/recovery.spec.ts) |
| [데모 Playwright](../../demo-e2e/demo.spec.ts) | 정적 결과물의 승인·거부, 토론 중지, 기억 반영, 통신 격리, 키보드 초점 순환과 복귀, 320px 다크 모드에서 승인 |

수동 시연은 `npm run preview:demo`로 시작한다. [체험 순서](../../README.md#브라우저-데모)를 따라가며 개발자 도구에서 정적 파일 이외의 요청이 없는지 확인한다. 실제 운영 연결은 별도 검증 대상이다.

## 배포본 확인

[배포본 검사](../../scripts/check-demo.mjs)는 인터넷을 차단한 Chromium에서 로컬 파일을 열고, 별도 페이지에서 가상 호스트의 하위 경로로 정적 파일을 제공한다. 두 경우 모두 가이드에서 지휘 체험을 시작하고 새로고침 전후의 작업 링크, 허용 후 최종 보고, 초기화를 확인한다. 콘솔 오류와 외부 요청도 확인한다.
