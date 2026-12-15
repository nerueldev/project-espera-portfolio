# Espera 2.0 Alpha.1 개발·검증 로그

- **버전**: `2.0.0-alpha.1`
- **검증 기준 커밋**: `ec7d6d3` (초기 검토 기준 `7f09f1b` 이후 정리)
- **인프라 전제**: AWS(EC2) 오프라인 — 실제 AWS 배포·구독 CLI·운영 데이터 미포함
- **검증 환경 및 결과**: Windows 로컬 및 GitHub CI — Vitest **89개**, Playwright **6개** 통과
- **GitHub CI 실행 기록**: Actions Run #49327974964

## 1. 목표 및 전제

AWS 인프라를 기동하지 않은 상태에서 새 체크아웃과 Windows 개발 환경 기준으로 Espera 2.0의 기본 빌드, 방 설정, 로컬 SQLite 저장, 모의 실행기 및 브라우저 E2E 동작을 검증하는 것을 목표로 했다.

## 2. 구현된 항목 (Implemented)

- **문서·버전 정렬 및 통합 빌드**
  - 대화방과 작업 위임 중심으로 2.0 문서([ARCHITECTURE-2.0.md](../../ARCHITECTURE-2.0.md))를 정리하고 1.0 레거시 문서와 구분했다.
  - 워크스페이스 버전을 통일하고 루트 `build` 스크립트에 EC2 실행기 `@espera/agentd` 빌드를 포함했다. ([package.json](../../package.json), [build.mjs](../../packages/agentd/build.mjs))
- **방별 설정 및 의존성 갱신**
  - `conversations.settings_json` 열을 추가하는 마이그레이션([0007_room_settings.sql](../../packages/server/migrations/0007_room_settings.sql))을 두고, 방별 모델 설정에서 일부 AI만 선택할 수 있게 처리했다. ([rooms.ts](../../packages/server/src/agents/rooms.ts))
  - `@getpaseo/client`를 `0.21.3`으로, `zod` 등 의존성을 갱신했다. ([packages/agentd/package.json](../../packages/agentd/package.json))
- **Windows 및 로컬 SQLite 실행 안정화**
  - Windows 환경에서는 shebang 직접 실행 대신 Node로 테스트용 CLI 스크립트를 실행하도록 어댑터를 보완했다. ([agentd.test.ts](../../packages/agentd/test/agentd.test.ts))
  - 로컬 SQLite 파일을 다시 열 때 기존 열이 있으면 `ALTER TABLE ... ADD COLUMN` 중복 오류를 건너뛰도록 수정했다. ([test-db.ts](../../packages/server/src/test-utils/test-db.ts), [local-db.ts](../../packages/server/src/db/local-db.ts))
- **E2E DB 격리 및 보안 테스트 정리**
  - Playwright 실행 시 개발자 로컬 DB와 분리된 임시 메모리 DB(`ESPERA_EPHEMERAL_DB=1`)를 사용하도록 구성했다. ([playwright.config.ts](../../playwright.config.ts))
  - MCP 토큰 테스트가 실행마다 임의 값을 생성하도록 유지하고, 과거 커밋 `179fe5f`의 테스트 고정 문자열 탐지 한 건에만 커밋·파일·규칙·줄 번호 일치 예외를 적용했다. ([ALPHA.md](../ALPHA.md))

## 3. 검증된 항목 (Verified)

커밋 `ec7d6d3` 기준으로 Windows 환경과 GitHub CI(#49327974964)에서 Vitest **89개**와 Playwright **6개** 통과를 확인했다.

| 대상 | 검증 방법 (오프라인) | 실제 검증 범위 밖 |
| --- | --- | --- |
| 작업 실행기 ([agentd.ts](../../packages/agentd/src/agentd.ts)) | 테스트용 CLI를 실제 자식 프로세스로 실행해 응답, 취소, 시간 초과, 재전송 확인 (Windows는 Node로 실행, Linux는 직접 호출) | 실제 구독 CLI, EC2 계정 전환 |
| 대화방 ([RoomScreen.tsx](../../packages/client/src/screens/RoomScreen.tsx), [NewRoomScreen.tsx](../../packages/client/src/screens/NewRoomScreen.tsx)) | 브라우저에서 지휘자, 위임 횟수, 프로젝트 선택 및 새로고침 후 API 저장값 확인, 오프라인 전송 실패 시 메시지 미잔존 확인 | Durable Object와 EC2 간 실제 WebSocket 통신 |
| 로컬 데이터 ([test-db.ts](../../packages/server/src/test-utils/test-db.ts)) | SQLite 파일 내보내기 후 재오픈 시 기존 데이터와 방 설정 열 유지 확인, Playwright 메모리 DB 격리 | 운영 Cloudflare D1 마이그레이션 |
| 인증 ([App.tsx](../../packages/client/src/App.tsx)) | 모의 인증 응답으로 모바일 인증 교환 순서와 로그아웃 검증, 계정 삭제·잘못된 BYOK 키는 단위 테스트 검증 | 실제 GitHub OAuth 로그인 |

## 4. 식별된 장애 및 향후 과제 (Future)

Alpha.1 검토 과정에서 아래 장애 가능성과 후속 과제를 기록했다. 이 중 시스템 장애 복구 항목은 [Alpha.2 로그](./alpha-2.md)에서 구현 및 오프라인 회귀 검증을 진행했다.

1. **작업 조회 RPC 연속 실패 시 기한 누락**: [link-do.ts](../../packages/server/src/agents/link-do.ts)에서 조회 RPC가 계속 실패하면 3시간 대기 기한을 확인하기 전에 넘어가는 문제. (→ Alpha.2에서 처리)
2. **원격 중지 실패 오기록**: `stopRoom`이 원격 중지 실패에도 취소 완료로 기록할 수 있는 문제. (→ Alpha.2에서 처리)
3. **작업 생성 응답 지연 시 추적 혼입**: `work.create` 응답 대기 중 방 중지나 새 지휘 시작 시 이전 작업이 누락되거나 다음 실행에 섞이는 문제. (→ Alpha.2에서 처리)
4. **지휘 모드 기억 추출 조건 불일치**: 첫 응답 전 `turns_done`이 1로 설정되지만 추출 조건이 0이던 문제. (→ Alpha.2에서 처리)
5. **운영 인프라 실연동 미검증**: Paseo `0.21.3` 실제 데몬과의 작업 생성·승인·중지·재연결, AWS EC2 및 운영 D1/OAuth 검증은 운영 재개 전 과제로 남음.
6. **프론트엔드 후속 과제**:
   - [ui.tsx](../../packages/client/src/app/ui.tsx) `Sheet` 포커스 처리 반복 및 키보드 접근성 검증
   - [SettingsScreen.tsx](../../packages/client/src/screens/SettingsScreen.tsx)와 [NewRoomScreen.tsx](../../packages/client/src/screens/NewRoomScreen.tsx)의 번역 방식·한국어 문구 통합
   - 모바일 키보드·하단 안전 영역 가림 여부 점검 및 데스크톱 상세 화면 상위 이동 경로 보강
   - 초기 JS 번들 Vite 500 kB 경고 분석

## 관련 문서

- [Alpha.2 개발·검증 로그](./alpha-2.md)
- [원본 Alpha 검토 기록](../ALPHA.md)
- [멀티 AI 개발 워크플로우](../ai-development/workflow.md)
- [포트폴리오 기술 개요](../portfolio/overview.md)
- [Espera 2.0 아키텍처](../../ARCHITECTURE-2.0.md)
- [변경 이력](../../CHANGELOG.md)
