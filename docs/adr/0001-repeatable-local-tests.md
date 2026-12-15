# ADR 0001. 로컬 테스트에서 실행 환경의 차이를 흡수한다

**상태:** 적용됨 · `ec7d6d3` (알파 1) · [장애 사례 1–3](../troubleshooting/README.md#case-1)

## 배경

Windows는 스크립트 첫 줄의 인터프리터 지시문만으로 테스트 CLI를 실행하지 못한다. 한편 마이그레이션 이력이 없는 로컬 SQLite 파일을 다시 열면 이미 추가한 열을 또 만들게 된다. 두 문제 모두 애플리케이션 동작을 검증하기 전에 발생한다.

## 결정

- Windows에서는 [테스트 어댑터](../../packages/agentd/test/agentd.test.ts)가 `process.execPath`에 스크립트 경로와 원래 인자를 차례로 넘긴다. [상태 조회](../../packages/agentd/src/catalog.ts)에도 인터프리터를 지정할 수 있게 했다. 다른 플랫폼은 직접 실행 경로를 유지한다.
- [로컬 DB 초기화](../../packages/server/src/test-utils/test-db.ts)는 기존 파일에서 `PRAGMA table_info`로 확인한 열의 `ADD COLUMN`만 건너뛴다. [sql.js 어댑터](../../packages/server/src/db/sqljs-adapter.ts)는 내보내기로 연결이 다시 열린 직후 외래 키 검사를 켠다.
- [잠금 파일](../../package-lock.json)과 의존성 선언을 함께 갱신했다. Zod 4에서 방별 모델을 일부만 지정할 수 있도록 [공유 스키마](../../packages/shared/src/agents.ts)에 `z.partialRecord`를 썼다.

## 대안과 비용 (회고)

모든 플랫폼에서 Node로 실행하면 분기는 줄지만 직접 실행 경로를 검증하지 못한다. 마이그레이션 파일 전체를 생략하면 같은 파일의 누락된 인덱스까지 건너뛴다. 열 단위 판별은 기존 파일을 그대로 쓰는 대신 현재 SQL 작성 형식에 의존한다.

## 검증과 한계

[실행기 테스트](../../packages/agentd/test/agentd.test.ts)는 모의 CLI의 스트림·취소·시간 초과를, [재개방 테스트](../../packages/server/src/tests/local-reopen.test.ts)는 저장값과 방 설정 열, 내보내기 직후의 외래 키 설정을 확인한다. 이 테스트로 일반 SQL의 재실행 안전성이나 의존성 감사 건수를 판정할 수는 없다.
