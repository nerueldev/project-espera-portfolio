# Project Espera 2.0 기술 개요

**Cloudflare에 대화와 기억을 두고, EC2에서 구독형 AI CLI와 실제 작업을 실행하는 개인용 멀티 AI 워크스페이스**

- **현재 버전**: `v2.0.0-beta.2` ([CHANGELOG.md](../../CHANGELOG.md))
- **인프라 상태**: AWS(EC2) 오프라인 — 현재 검증은 로컬·CI 오프라인 범위 기준
- **레거시 분리**: BYOK 기반 1.0 코드는 별도 레거시 저장소로 분리됨 ([README.md](../../README.md))

## [브라우저에서 1분 시연](https://nerueldev.github.io/project-espera-portfolio/)

[가이드](walkthrough.md)에서 지휘 데모를 시작한다. 승인 대기 중 새로고침하면 같은 작업이 유지된다. 허용과 거부에 따라 최종 보고가 달라진다. 기억 데모에서 오전 집중 시간을 승인하면 다음 일정의 배치가 바뀐다.

이 동작은 [브라우저 시뮬레이션](../adr/0004-browser-demo.md)으로 재현한다. 원격 작업의 중복 방지와 재연결 처리는 [서버와 에이전트의 장애 테스트](../development/alpha-2.md)로 별도 검증했다. [Beta.1](../development/beta-1.md)은 정적 사이트와 단일 HTML을 모두 지원한다.

## 1. 아키텍처 요약

브라우저를 닫아도 대화방 진행 상태와 실제 코드·저장소 작업의 수명이 이어지도록 **제어 평면(Cloudflare)**과 **실행 평면(AWS EC2)**을 분리했다. 세부 경로와 배포 구성은 [ARCHITECTURE-2.0.md](../../ARCHITECTURE-2.0.md)에 정리되어 있다.

- **제어 평면 (Cloudflare)**:
  - `espera2-web` ([App.tsx](../../packages/client/src/App.tsx)): 대화·작업·기억·설정 UI와 Pages Function `/api/*` 프록시
  - `espera2-api` ([app.ts](../../packages/server/src/app.ts)): GitHub OAuth·소유자 제한, 방 API, SSE 중계
  - `AgentLink` Durable Object ([link-do.ts](../../packages/server/src/agents/link-do.ts)): 턴 조율, 지휘 모드 위임, 60초 알람·3시간 대기 한도, 로컬 SQLite 복구 상태 관리
  - `espera2-db` (D1) & `Workers AI` / `espera2-memories` (Vectorize): 대화·방 설정([0007_room_settings.sql](../../packages/server/migrations/0007_room_settings.sql)) 및 장기 기억 임베딩·검색([lifecycle.ts](../../packages/server/src/memory/lifecycle.ts))
- **실행 평면 (AWS EC2, 현재 오프라인)**:
  - `agentd` ([main.ts](../../packages/agentd/src/main.ts), [agentd.ts](../../packages/agentd/src/agentd.ts)): 토큰 인증 후 Worker로 아웃바운드 WebSocket을 열어 실행 요청을 중계
  - `PaseoBridge` ([paseo.ts](../../packages/agentd/src/paseo.ts)): `@getpaseo/client` `0.21.3` 기반 실제 작업 생성·조회·중지 브리지
  - OS 계정 분리: `espera-agentd`(데몬 중계), `espera-chat`(`chat-exec` 대화 CLI), `espera`(Paseo 작업·GitHub CLI)

### Alpha.4 화면과 접근성

[데스크톱](../screenshots/alpha-4-home.png)과 [모바일](../screenshots/alpha-4-mobile.png)에서 지휘자의 역할 분담을 먼저 보여 주고 [작업 승인](../screenshots/alpha-4-approval.png)까지 이어진다. 대화 설정에서는 키보드로 항목을 순환하고 닫은 뒤 원래 버튼으로 돌아갈 수 있다. [화면 로딩 설계](../adr/0005-route-loading.md)와 [번들 측정](../benchmarks/README.md)에서 초기 로딩 비용을 줄인 방법을 확인할 수 있다.

### Alpha.3에서 직접 확인할 수 있는 동작

[로컬 데모](../../README.md#브라우저-데모)에서 작업 한 건을 승인 대기 상태로 둔 뒤 새로고침하고 거부해 보세요. 같은 작업이 유지되고 지휘자가 거부 결과를 보고합니다. 실제 원격 작업 복구의 근거는 [Alpha.2 장애 주입 테스트](../development/alpha-2.md)에 따로 기록했습니다.

## 2. 핵심 엔지니어링 포인트 (Alpha.1 ~ Alpha.2)

### 지휘 모드 위임과 장애 복구 ([orchestrate.ts](../../packages/server/src/agents/orchestrate.ts), [link-do.ts](../../packages/server/src/agents/link-do.ts))
- 지휘자 응답의 `<delegate>` 태그를 서버가 해석해 참여 AI에게 대화 위임 또는 Paseo 작업 위임을 수행하며, 같은 라운드의 동일 AI 지시는 합쳐진다.
- **중복 생성 방지**: 작업 카드 메시지 ID를 생성 전에 저장하고 `esperaDelegationId` 라벨로 기록해, 생성 응답이 유실돼도 자동 재생성 대신 `work.findDelegation`으로 기존 작업을 조회·복구한다. ([paseo.ts](../../packages/agentd/src/paseo.ts))
- **늦은 응답 차단과 중지 추적**: 위임마다 `batchId`를 부여해 이전 묶음의 지연 응답이 현재 실행에 섞이지 않게 막고, DO 로컬 SQLite(`work_creates`, `work_stops`)로 중지 요청과 원격 종료 확인을 분리 추적(1분~15분 백오프, 재연결 시 즉시 확인)한다.
- **기억 추출 정합성**: 지휘 모드에서는 중간 위임문을 건너뛰고 최종 지휘자 응답만 기억 후보 추출 대상으로 사용하며, 중복 전달된 실행 ID를 건너뛴다.

### AWS 없는 오프라인 검증 하네스
- 실제 `AgentLink` 핸들러와 SQLite를 유지한 채 DO 재시작·장시간 단절·지연 응답·중지 실패를 재현하는 회귀 테스트를 구성했다. ([agent-link.test.ts](../../packages/server/src/tests/agent-link.test.ts))
- Windows와 Linux 모두에서 테스트용 CLI를 실제 자식 프로세스로 실행해 응답·취소·시간 초과·재전송을 검증하고, Playwright E2E는 임시 메모리 DB로 격리해 재연결·중지 재시도·방 설정을 확인한다. ([agentd.test.ts](../../packages/agentd/test/agentd.test.ts), [recovery.spec.ts](../../e2e/recovery.spec.ts), [playwright.config.ts](../../playwright.config.ts))

## 3. 구현 · 검증 · 향후 과제 구분

| 구분 | 항목 | 근거 / 위치 |
| --- | --- | --- |
| **구현됨 (Implemented)** | Cloudflare 제어 평면(`espera2-web`, `espera2-api`, `AgentLink`, D1 `0007`), EC2 실행기(`agentd`, `PaseoBridge`, 번들 스크립트), 지휘 모드 위임·복구 로직, 대화·작업·설정 UI | [ARCHITECTURE-2.0.md](../../ARCHITECTURE-2.0.md), [link-do.ts](../../packages/server/src/agents/link-do.ts), [paseo.ts](../../packages/agentd/src/paseo.ts), [RoomScreen.tsx](../../packages/client/src/screens/RoomScreen.tsx), [WorkView.tsx](../../packages/client/src/components/Work/WorkView.tsx) |
| **검증됨 (Verified, AWS 오프라인)** | **Alpha.1 (`ec7d6d3`)**: Windows 및 GitHub CI — Vitest **89개**, Playwright **6개** 통과<br>**Alpha.2 (`e3f29c1`)**: GitHub CI — Vitest **106개**, Playwright **9개** 통과 | Alpha.1 CI, Alpha.2 CI, [alpha-1.md](../development/alpha-1.md), [alpha-2.md](../development/alpha-2.md) |
| **향후 과제 (Future / Unverified)** | • 운영 재개 전: 실제 EC2 + Paseo `0.21.3` + Cloudflare Durable Object + D1 `0007` + 실제 OAuth·구독 CLI 통합 검증<br>• 프론트엔드 번역 통합과 실제 모바일 기기 키보드 검증 | [README.md](../../README.md), [ALPHA.md](../ALPHA.md), [build-agentd-assets.sh](../../scripts/build-agentd-assets.sh) |

## 4. 멀티 AI 협업 방식 요약

사용자가 개발 범위, 모델 구성, AWS 오프라인 전제를 선정하고, 역할별로 모델을 분리해 개발·검증을 진행했다.

- **Codex**: 기획(Planning), 통합 테스트, 검증(Validation)
- **OpenCode Astra**: 시스템(System) 코어 구현
- **Claude Pro**: UI 구현
- **AGY Gemini**: 문서화(Docs) 및 QA
- **AGY Opus**: 코드·설계 리뷰(Review)

자세한 흐름은 [멀티 AI 개발 워크플로우](../ai-development/workflow.md)를 참고한다.

## 5. 관련 문서

- [Alpha.1 개발·검증 로그](../development/alpha-1.md)
- [Alpha.2 개발·검증 로그](../development/alpha-2.md)
- [멀티 AI 개발 워크플로우](../ai-development/workflow.md)
- [원본 Alpha 검토 기록](../ALPHA.md)
- [Espera 2.0 아키텍처](../../ARCHITECTURE-2.0.md)
- [변경 이력](../../CHANGELOG.md)
