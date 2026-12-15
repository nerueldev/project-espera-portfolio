# 멀티 AI 개발 워크플로우 기록

Espera 2.0의 Alpha.1(`ec7d6d3`)과 Alpha.2(`e3f29c1`) 개발·검증 과정에서 적용한 역할 분담형 AI 협업 워크플로우를 정리한다.

## 1. 운영 전제 및 책임 경계

- **사용자(개발자)가 명시적으로 결정한 항목**:
  - 각 단계의 개발·검증 범위(Scope) 선정
  - 역할별 AI 모델 구성 선택
  - AWS 인프라를 기동하지 않는 오프라인 검증 전제 채택
- 이 문서에는 위에서 확인된 범위 외의 수동 구현·세부 설계 결정을 임의로 추정해 기록하지 않으며, 계정 식별자나 구독 정보는 포함하지 않는다.

## 2. 역할 분담

| 주체 / 모델 | 담당 역할 | 주요 산출 영역 |
| --- | --- | --- |
| **사용자** | 범위·모델 선택, AWS 오프라인 전제 결정 | 마일스톤 목표 및 제약 조건 |
| **Codex** | 기획(Planning), 통합 테스트, 검증(Validation) | 작업 계획, 회귀·통합 테스트([agent-link.test.ts](../../packages/server/src/tests/agent-link.test.ts), [paseo-delegation.test.ts](../../packages/agentd/test/paseo-delegation.test.ts), [recovery.spec.ts](../../e2e/recovery.spec.ts)), CI 검증 |
| **OpenCode Astra** | 시스템(System) 구현 | `AgentLink` Durable Object([link-do.ts](../../packages/server/src/agents/link-do.ts)), 지휘·위임 상태([orchestrate.ts](../../packages/server/src/agents/orchestrate.ts)), `agentd` 및 Paseo 브리지([agentd.ts](../../packages/agentd/src/agentd.ts), [paseo.ts](../../packages/agentd/src/paseo.ts)), 로컬 DB 처리([test-db.ts](../../packages/server/src/test-utils/test-db.ts)) |
| **Claude Pro** | UI 구현 | 대화·새 방·작업·설정 화면([RoomScreen.tsx](../../packages/client/src/screens/RoomScreen.tsx), [NewRoomScreen.tsx](../../packages/client/src/screens/NewRoomScreen.tsx), [WorkView.tsx](../../packages/client/src/components/Work/WorkView.tsx), [SettingsScreen.tsx](../../packages/client/src/screens/SettingsScreen.tsx)) |
| **AGY Gemini** | 문서화(Docs) 및 QA | 아키텍처·릴리스·개발 로그 문서([ARCHITECTURE-2.0.md](../../ARCHITECTURE-2.0.md), [ALPHA.md](../ALPHA.md), [CHANGELOG.md](../../CHANGELOG.md)), QA 점검 |
| **AGY Opus** | 리뷰(Review) | 구현 변경사항, 경계 조건 및 장애 시나리오 검토 |

## 3. 작업 흐름

```mermaid
flowchart LR
  User["사용자<br/>(범위·모델·AWS 오프라인 전제)"] --> Plan["Codex<br/>(기획·검증 기준)"]
  Plan --> Sys["OpenCode Astra<br/>(시스템 구현)"]
  Plan --> UI["Claude Pro<br/>(UI 구현)"]
  Sys --> Review["AGY Opus<br/>(리뷰)"]
  UI --> Review
  Review --> Test["Codex<br/>(통합 테스트·검증)"]
  Test --> Docs["AGY Gemini<br/>(QA·문서화)"]
```

1. **범위 및 제약 확정 (사용자)**: 단계별 목표, 사용할 모델 역할, AWS 오프라인 전제를 정한다.
2. **계획 수립 (Codex)**: 요구사항을 구현 단위와 오프라인 검증 시나리오로 분해한다.
3. **영역별 구현 (OpenCode Astra / Claude Pro)**: 시스템 코어(서버·DO·`agentd`)와 프론트엔드 UI를 역할을 분리해 구현한다.
4. **코드·설계 리뷰 (AGY Opus)**: 상태 전이 누락, 재연결·지연 응답·중복 처리 등 경계 조건을 점검한다.
5. **통합 테스트 및 검증 (Codex)**: 실제 코드와 로컬 SQLite·모의 어댑터·Playwright를 결합한 회귀 테스트를 작성하고 CI 통과를 확인한다.
6. **QA 및 문서화 (AGY Gemini)**: 화면 흐름과 오류 처리를 QA하고, 검증된 사실과 남은 제약을 문서에 반영한다.

## 4. Alpha.1 → Alpha.2 적용 결과

- **Alpha.1 (`ec7d6d3`)**: AWS 오프라인 상태에서 빌드·로컬 SQLite·Windows 테스트 CLI·E2E DB 격리를 구축하고, 검증 과정에서 지휘방 장애 과제 5건을 도출했다.
  - 검증 기록: Windows 로컬 및 GitHub CI(#49327974964), Vitest **89개**, Playwright **6개** 통과 ([상세 로그](../development/alpha-1.md))
- **Alpha.2 (`e3f29c1`)**: Alpha.1에서 도출한 장애를 시스템(`batchId`, `work_creates`/`work_stops`, `work.findDelegation`, 기억 추출 조건), UI(재연결 재조회, 중지 재시도), 회귀·E2E 테스트로 분담해 해결했다.
  - 검증 기록: GitHub CI(#49330950114), Vitest **106개**, Playwright **9개** 통과 ([상세 로그](../development/alpha-2.md))

### Alpha.3 통합 기록

OpenCode Astra가 브라우저 상태 처리와 초기 설계 문서를, Claude가 체험 화면을, Gemini가 예시 대화와 이전 단계 로그를 작성했다. AGY Opus의 검토로 구독 해제 시점, 잘못된 JSON 처리, 토론 첫 발화자 누락을 점검했다. Codex가 통신 분리, 작업 복귀 동선, 기억 반영, 테스트와 문서 통합을 담당했다. [검증 범위](../development/alpha-3.md)

## 5. 적용 상태 구분 (Implemented / Verified / Future)

- **적용됨 (Implemented)**: 역할별 모델 분담, 오프라인 회귀 테스트 중심 검증 루프, 변경 이력·장애 기록 문서화 체계.
- **검증됨 (Verified)**: Alpha.1(`ec7d6d3`, Vitest 89 / Playwright 6)과 Alpha.2(`e3f29c1`, Vitest 106 / Playwright 9)의 GitHub CI 통과 및 오프라인 장애 복구 시나리오 재현.
- **향후 과제 (Future)**: AWS EC2·Paseo 실제 데몬·Cloudflare 운영 배포 환경에서의 실연동 검증, 프론트엔드 후속 과제([ALPHA.md](../ALPHA.md)) 처리.

## 관련 문서

- [Alpha.1 개발·검증 로그](../development/alpha-1.md)
- [Alpha.2 개발·검증 로그](../development/alpha-2.md)
- [포트폴리오 기술 개요](../portfolio/overview.md)
- [원본 Alpha 검토 기록](../ALPHA.md)

## Alpha.4 협업 기록

Claude Opus 5.5가 시나리오 화면과 탐색 영역을 구성했다. OpenCode GPT 6.3 Astra는 공통 스타일과 모달, 대화와 승인 UI, 화면별 로딩을 독립적으로 구현했다. Gemini 4 Neon은 한국어 제목 후보를 제안했다. Codex가 모바일 버튼 겹침과 중복 안내를 수정하고, 시나리오 문구와 설정의 가상 상태 표시를 정리했다. [개발 로그](../development/alpha-4.md)에 통합 검증 범위를 남겼다.

## Alpha.5와 Beta.1 협업 기록

OpenCode GPT 6.3 Astra가 손상 데이터 복구, 라우팅, 하위 경로 빌드 구성을 맡았다. Claude Opus 5.5는 체험 가이드와 시나리오 시작 동작을 구현했고 Gemini 4 Neon이 시연 설명 초안을 제안했다. Codex는 저장소 접근 실패 처리와 화면 통합, 단일 HTML, 브라우저 검증, 시연 녹화와 소스 배포본 점검을 담당했다.
