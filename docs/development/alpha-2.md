# Espera 2.0 Alpha.2 개발·검증 로그

- **버전**: `2.0.0-alpha.2`
- **검증 기준 커밋**: `e3f29c1`
- **인프라 전제**: AWS(EC2) 오프라인 — 운영 배포 및 실제 EC2/Paseo 연동 미포함
- **검증 결과**: Vitest **106개**, Playwright **9개** 통과 (Alpha.1 대비 Vitest +17, Playwright +3)
- **GitHub CI 실행 기록**: Actions Run #49330950114

## 1. 목표

[Alpha.1](./alpha-1.md)에서 식별한 지휘방의 작업 위임·중지·단절 복구·기억 추출 장애를 해결하고, AWS를 기동하지 않은 상태에서 실제 `AgentLink` 로직, 로컬 SQLite, 모의 Paseo 어댑터, 브라우저 E2E로 회귀 검증을 수행하는 것이 목표다.

## 2. 구현된 항목 (Implemented)

### 2.1 위임 묶음 분리와 생성 복구
- **구현 위치**: [link-do.ts](../../packages/server/src/agents/link-do.ts), [orchestrate.ts](../../packages/server/src/agents/orchestrate.ts), [paseo.ts](../../packages/agentd/src/paseo.ts)
- 방이 위임을 시작할 때마다 새 `batchId`를 부여해 늦게 도착한 생성·조회 응답이 다음 요청의 상태를 덮어쓰지 않도록 분리했다.
- 작업을 생성 중이거나 승인을 기다리는 동안에는 지휘자를 다시 호출하지 않는다.
- `AgentLink` 내부 SQLite에 `work_creates` 테이블을 추가했다(D1 스키마 변경 없음).
- 작업 카드의 메시지 ID를 생성 전에 저장하고 Paseo 라벨(`source: 'espera'`, `esperaDelegationId`)에 기록한다. 생성 응답을 잃으면 새 작업을 자동 생성하지 않고 `work.findDelegation`으로 기존 작업을 조회해 복구한다.
- 정상 조회에서 3회 연속 찾지 못하면 작업 카드에 수동 확인 안내를 남기며, 통신 실패는 미조회 횟수에 포함하지 않는다. 페이지네이션이 끝나지 않거나 서로 다른 작업이 중복 일치하면 오류로 거부한다.

### 2.2 중지 요청과 원격 종료 확인 분리
- **구현 위치**: [link-do.ts](../../packages/server/src/agents/link-do.ts), [orchestrate.ts](../../packages/server/src/agents/orchestrate.ts)
- `AgentLink` 내부 SQLite에 `work_stops` 테이블을 추가해 중지 요청과 실제 종료 확인을 분리했다.
- 중지 요청이 수락되면 상태 조회만 이어가고, 요청 자체가 실패하면 작업 상태를 먼저 확인한 뒤 재시도한다.
- 확인 간격은 1분에서 최대 15분까지 늘어나며, `agentd` 재연결 시 확인 시점을 앞당긴다. 사용자가 같은 작업에 새 지시를 성공적으로 보내면 이전 중지 재시도를 종료한다.
- 대화용 CLI 취소 응답이 없으면 15초 뒤 알람부터 로컬 대기를 종료하고, 원격 종료가 확인되지 않으면 오류로 기록한다.
- 위임된 Paseo 작업은 상태 조회 실패 여부와 분리해 3시간 대기 기한(`WORK_DELEGATION_TIMEOUT_MS`, 60초 알람 간격 `WORK_POLL_MS`)을 적용하며, 기한 초과 후에도 원격 종료 확인은 독립적으로 진행한다.

### 2.3 지휘 모드 기억 추출 정리
- **구현 위치**: [link-do.ts](../../packages/server/src/agents/link-do.ts), [lifecycle.ts](../../packages/server/src/memory/lifecycle.ts)
- 기억 추출이 활성화된 지휘방에서는 중간 위임문을 건너뛰고, 위임 없이 마친 답변 또는 마지막 지휘자 보고에 한해 기억 후보 추출을 요청한다.
- 이미 처리한 실행 ID가 다시 전달되면 중복 추출을 건너뛴다.

### 2.4 프론트엔드 재연결 및 중지 재시도
- **구현 위치**: [RoomScreen.tsx](../../packages/client/src/screens/RoomScreen.tsx), [WorkView.tsx](../../packages/client/src/components/Work/WorkView.tsx)
- 대화 화면과 작업 상세 화면에서 연결 복구 후 최신 상태를 다시 조회하도록 처리했다.
- 중지 요청 실패 시 오류 상태를 유지하고 재시도할 수 있으며, 원격 작업이 사라진 경우를 처리한다.

## 3. 검증된 항목 (Verified)

커밋 `e3f29c1` 기준으로 GitHub CI(#49330950114)에서 Vitest **106개**, Playwright **9개**가 모두 통과했다.

| 테스트 계층 | 파일 | 검증 내용 | 대체(모의) 대상 |
| --- | --- | --- | --- |
| `AgentLink` 회귀 테스트 | [agent-link.test.ts](../../packages/server/src/tests/agent-link.test.ts) | 실제 방·실행 처리 코드와 SQLite 유지 재시작을 통해 장시간 단절, 중지 응답 누락, 승인 대기, 지연된 생성·조회 응답, 재연결 후 중지 재확인, 결과 중복 전달 검증 | Cloudflare 런타임, 시계, 원격 WebSocket, 기억 추출 응답 |
| Paseo 어댑터 테스트 | [paseo-delegation.test.ts](../../packages/agentd/test/paseo-delegation.test.ts) | 라벨 기반 위임 작업 복구, `delegationId` 미지정 호환, 정확 라벨 일치 검사, 페이지 이동, 중복·불완전 검색 결과 거부 | Paseo 데몬 클라이언트 API |
| 브라우저 복구 E2E | [recovery.spec.ts](../../e2e/recovery.spec.ts) | 스트림 단절 후 재연결·최종 보고 동기화, 방 중지 실패 시 재시도 및 `idle` 재조회 전 제어 유지, 작업 상세 중지 오류 유지 및 사라진 원격 작업 처리 | 네트워크 라우트 응답(임시 메모리 DB 사용) |

## 4. 미검증 항목 및 향후 과제 (Future)

- **실제 운영 조합 미검증**: 실제 AWS EC2(`espera-agentd`, `espera-chat`, `espera`), Paseo `0.21.3` 데몬, Cloudflare Durable Object 조합에서의 네트워크 단절·재연결 및 작업 생성·승인·중지는 아직 검증하지 않았다.
- **운영 재개 시 선행 조건**: 이전 `agentd`에는 라벨 조회(`work.findDelegation`) 기능이 없으므로 운영 재개 전에 D1 [0007_room_settings.sql](../../packages/server/migrations/0007_room_settings.sql) 적용, [build-agentd-assets.sh](../../scripts/build-agentd-assets.sh) 실행 및 새 `agentd`와 Worker의 동시 검증이 필요하다. 작업 ID를 확인하지 못한 경우 재실행 전 작업 탭을 수동 확인해야 한다.
- **프론트엔드 후속 과제**: [ALPHA.md](../ALPHA.md)에 남아 있는 `Sheet`([ui.tsx](../../packages/client/src/app/ui.tsx)) 포커스 처리, [SettingsScreen.tsx](../../packages/client/src/screens/SettingsScreen.tsx)·[NewRoomScreen.tsx](../../packages/client/src/screens/NewRoomScreen.tsx) 번역 및 한국어 문구 통합, 모바일 안전 영역·데스크톱 상위 이동 경로 보강, Vite 초기 JS 번들 500 kB 경고 분석.
- **`Beta.1` 예정**: AWS 인프라 없이 전체 대화·위임 흐름을 체험할 수 있는 시뮬레이션 데모(Simulated Demo) 추가 예정. ([README.md](../../README.md))

## 관련 문서

- [Alpha.1 개발·검증 로그](./alpha-1.md)
- [원본 Alpha 검토 기록](../ALPHA.md)
- [멀티 AI 개발 워크플로우](../ai-development/workflow.md)
- [포트폴리오 기술 개요](../portfolio/overview.md)
- [Espera 2.0 아키텍처](../../ARCHITECTURE-2.0.md)
- [변경 이력](../../CHANGELOG.md)
