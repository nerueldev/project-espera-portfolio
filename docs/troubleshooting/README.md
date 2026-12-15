# 로컬 장애 진단 색인

| 증상 | 관련 결정 |
| --- | --- |
| [1. Windows에서 테스트 CLI 실행 시 `EFTYPE`](#case-1) | [ADR 0001](../adr/0001-repeatable-local-tests.md) |
| [2. SQLite 재개방 시 열 중복](#case-2) | [ADR 0001](../adr/0001-repeatable-local-tests.md) |
| [3. 의존성 감사 12 → 0의 근거 확인](#case-3) | [ADR 0001](../adr/0001-repeatable-local-tests.md) |
| [4. 방은 멈췄지만 작업은 실행 중](#case-4) | [ADR 0002](../adr/0002-delegated-work-recovery.md) |
| [5. 오프라인에서 위임 기한 초과](#case-5) | [ADR 0002](../adr/0002-delegated-work-recovery.md) |
| [6. 작업 생성 응답 유실](#case-6) | [ADR 0002](../adr/0002-delegated-work-recovery.md) |
| [7. 늦은 조회 응답으로 화면이 과거 상태로 복귀](#case-7) | [ADR 0003](../adr/0003-async-result-selection.md) |
| [8. 지휘방 기억 후보 추출 누락](#case-8) | [ADR 0003](../adr/0003-async-result-selection.md) |

1–3은 `ec7d6d3`, 4–8은 `e3f29c1`의 변경을 기준으로 한다. 아래 재현 절차는 로컬 임시 DB와 모의 응답을 사용한다. 테스트 링크는 검증 항목을 가리킨다. [알파 검증 범위](../ALPHA.md)도 참고한다.

<a id="case-1"></a>
## 1. Windows에서 `spawn EFTYPE`

- **재현:** Windows에서 [모의 CLI](../../packages/agentd/test/fixtures/fake-cli.mjs)를 실행 파일처럼 직접 호출한다. 첫 줄의 `#!`만으로는 Node가 선택되지 않아 스트림 수신 전에 실패할 수 있다.
- **해결:** `fakeAdapter`에서 `process.execPath`를 실행하고 스크립트 경로를 원래 인자 앞에 둔다. 입력은 그대로 전달한다. 상태 조회에도 [Node용 모의 스크립트](../../packages/agentd/test/fixtures/fake-work-status.mjs)를 쓴다.
- **테스트·한계:** [agentd.test.ts](../../packages/agentd/test/agentd.test.ts)의 스트림·취소·시간 초과·상태 조회를 확인한다. 실제 CLI나 다른 사용자로 실행하는 경로는 검증 대상이 아니다.

<a id="case-2"></a>
## 2. SQL 마이그레이션 재실행 시 `duplicate column name`

- **재현:** 임시 DB에 표식 행을 넣고 내보낸 뒤 같은 파일을 다시 연다. 기존 로직은 [0006](../../packages/server/migrations/0006_espera2_agents.sql)과 [0007](../../packages/server/migrations/0007_room_settings.sql)의 열 추가문을 다시 실행한다.
- **해결:** [초기화 코드](../../packages/server/src/test-utils/test-db.ts)에서 이미 존재하는 열의 추가문만 제외한다. 같은 파일의 테이블·인덱스 생성문은 실행한다. [내보내기](../../packages/server/src/db/sqljs-adapter.ts) 직후 `PRAGMA foreign_keys = ON`을 다시 적용한다.
- **테스트·한계:** [local-reopen.test.ts](../../packages/server/src/tests/local-reopen.test.ts)에서 내보내기 직후 `foreign_keys = 1`, 재개방 후 표식 행과 `settings_json`·`participants_json` 조회를 확인한다. 정규식은 현재 형식의 `ALTER TABLE … ADD COLUMN`만 처리한다.

<a id="case-3"></a>
## 3. `npm audit` 12 → 0의 근거 확인

- **재현:** 로컬에서 `git show ec7d6d3 -- package-lock.json`으로 변경 전후를 비교한다. **12 → 0은 제공된 당시 집계**다. 두 커밋에 감사 원본 보고서가 없어 잠금 파일만으로 건수를 재현할 수 없다.
- **해결:** [잠금 파일](../../package-lock.json) 기준으로 `@getpaseo/client`는 `0.20.2 → 0.21.3`, 루트 Zod는 `3.25.76 → 4.6.7`로 바뀌었다. [방 설정 스키마](../../packages/shared/src/agents.ts)는 일부 모델만 지정할 수 있도록 `z.partialRecord`로 전환했다.
- **테스트·한계:** [core.spec.ts](../../e2e/core.spec.ts)의 지휘방 설정 유지와 [paseo-delegation.test.ts](../../packages/agentd/test/paseo-delegation.test.ts)의 생성 계약 검사는 호환성 확인용이다. 특정 패키지별 감소 건수나 현재 감사 결과는 알 수 없다.

<a id="case-4"></a>
## 4. 방은 `idle`인데 작업은 `running`

- **재현:** 모의 `work.stop`을 실패시키거나 `{ ok: true }`를 반환한 뒤에도 `work.get`은 `running`을 돌려주게 한다. 방을 중지하고 작업 카드의 `runStatus`를 비교한다.
- **해결:** [AgentLink의 `attemptStop`](../../packages/server/src/agents/link-do.ts)은 `work_stops`에 요청을 남긴다. 수락 후에는 조회만 하고 실패 시에는 상태부터 확인한다. 시간 초과가 아닌 경우 원격 `canceled` 또는 수락 후 종료가 확인된 `idle`·`closed`를 근거로 취소를 표시한다.
- **테스트·한계:** [agent-link.test.ts](../../packages/server/src/tests/agent-link.test.ts)에서 실행 중인 작업의 취소 오표시 방지, 재시작과 `hello` 후 재확인을 확인한다. 방의 `idle`만으로는 원격 종료를 판단할 수 없다. 작업 탭에서 상태를 확인한다.

<a id="case-5"></a>
## 5. 오프라인에서 3시간이 지나도 계속 대기

- **재현:** 위임 직후 모의 연결을 끊고 저장소를 유지한 채 AgentLink를 다시 만든다. 가상 시계를 기한 1밀리초 전까지 진행한 뒤 한 번 더 조회 주기를 넘긴다. 이전 구현은 RPC 실패 시 기한 검사까지 건너뛰었다.
- **해결:** [`pollWorkDelegations`](../../packages/server/src/agents/link-do.ts)는 조회 실패 시에도 `startedAt`부터의 경과 시간을 계산한다. [3시간 한도](../../packages/server/src/agents/orchestrate.ts)에 도달한 미종료 작업은 대기에서 빼고 중지 확인을 별도로 예약한다.
- **테스트·한계:** [agent-link.test.ts](../../packages/server/src/tests/agent-link.test.ts)의 오프라인 재시작 사례에서 기한 전 대기 1건, 다음 알람 후 방 `idle`과 카드 `error`를 확인한다. 판정 시점은 알람 처리 때이며 원격 실행 시간의 상한은 아니다.

<a id="case-6"></a>
## 6. `work.create` 응답 유실로 작업 ID 미확인

- **재현:** 모의 생성 요청에서 라벨은 기록하되 응답은 시간 초과로 처리한다. 객체를 다시 만들고 복구 알람을 진행한다. 별도 사례로 방을 중지하고 새 요청을 시작한 뒤 이전 생성 응답을 반환한다.
- **해결:** [생성 전 기록한 메시지 ID](../../packages/server/src/agents/link-do.ts)로 [`work.findDelegation`](../../packages/agentd/src/paseo.ts)을 호출한다. `source=espera`와 `esperaDelegationId`가 모두 일치하는 단일 작업을 찾아 상태를 확인하고 필요하면 중지한다. 생성은 반복하지 않는다.
- **테스트·한계:** [AgentLink 테스트](../../packages/server/src/tests/agent-link.test.ts)는 생성 재전송 방지와 이전 묶음 정리를, [어댑터 테스트](../../packages/agentd/test/paseo-delegation.test.ts)는 중복·불완전한 조회 거부를 확인한다. 통신 실패는 미발견으로 세지 않는다. 정상 조회에서 세 번 찾지 못하면 재실행 전에 작업 탭을 직접 확인한다.

<a id="case-7"></a>
## 7. 늦은 응답이 최신 화면을 덮어씀

- **재현:** 방 조회 응답 `running`을 지연시키고 실시간 `room.state`로 `idle`을 먼저 전달한 뒤 이전 응답을 반환한다. 작업 상세에서는 중지 실패 직후 백그라운드 조회를 성공시킨다.
- **해결:** [RoomScreen](../../packages/client/src/screens/RoomScreen.tsx)은 `reloadSeq`와 `stateRevision`으로 이전 조회와 이벤트보다 오래된 상태를 거른다. [WorkView](../../packages/client/src/components/Work/WorkView.tsx)는 `listSeq`·`loadSeq`로 조회 순서를 확인하고 `actionError`를 별도로 유지한다. 스트림 재연결 후 다시 조회한다.
- **테스트·한계:** [recovery.spec.ts](../../e2e/recovery.spec.ts)는 503 이후 최종 보고 복구, 방 중지 재시도, 상세 오류 유지와 작업 소실을 확인한다. 위의 HTTP 응답과 실시간 이벤트 순서 역전은 별도 수동 확인 항목이다.

<a id="case-8"></a>
## 8. `orchestrate`에서 기억 후보 추출 누락

- **재현:** `memoryExtraction`을 켜고 지휘자가 바로 답하는 경우와 위임 후 최종 보고하는 경우를 비교한다. 지휘방은 첫 응답 전에 `turns_done = 1`이므로 기존 `=== 0` 조건을 통과하지 못했다.
- **해결:** [`completeRun`](../../packages/server/src/agents/link-do.ts)은 실행 중인 방에서 성공한 지휘자의 본문이 있을 때 `final`이거나 `conduct`에서 유효한 위임이 없는 경우에만 추출을 요청한다. 처리한 실행 행을 먼저 제거해 같은 `runId`의 재전달을 무시한다.
- **테스트·한계:** [agent-link.test.ts](../../packages/server/src/tests/agent-link.test.ts)에서 직접 답변은 한 번, 승인 대기 중에는 0번, 최종 보고 재전달 후에도 총 한 번 호출되는지 확인한다. 모의 추출기는 빈 배열을 반환하므로 후보 생성 품질이나 실제 저장 성공을 검증하지 않는다.
