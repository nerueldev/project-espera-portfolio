# Project Espera 기술 문서

[처음 실행하기](../README.md#브라우저-데모) · [포트폴리오 요약](portfolio/overview.md) · [전체 구조](../ARCHITECTURE-2.0.md)

| 단계 | 개발 기록 | 주요 설계 결정 |
| --- | --- | --- |
| Alpha.1 | [로컬 검증 환경](development/alpha-1.md) | [반복 가능한 테스트](adr/0001-repeatable-local-tests.md) |
| Alpha.2 | [장애 복구](development/alpha-2.md) | [위임 복구](adr/0002-delegated-work-recovery.md) · [비동기 결과 선택](adr/0003-async-result-selection.md) |
| Alpha.3 | [브라우저 시연](development/alpha-3.md) | [실행 경로 분리](adr/0004-browser-demo.md) |
| Alpha.4 | [화면 개선과 접근성](development/alpha-4.md) | [화면별 코드 분리](adr/0005-route-loading.md) |
| Alpha.5 | [오류 복구](development/alpha-5.md) | 저장소 및 경로 검증, 화면 복구 |
| Beta.1 | [데모 배포본 검증](development/beta-1.md) | [설치 없는 시연](adr/0006-demo-exports.md) · [시연 순서](portfolio/walkthrough.md) |
| Beta.2 | [공개와 검증](development/beta-2.md) | 위임 속성 해석과 Linux 실행 권한 |

- 검증할 때는 [테스트 절차](testing/README.md), [문제 해결 기록](troubleshooting/README.md), [번들 측정값](benchmarks/README.md)을 참고한다.
- [AI 협업 기록](ai-development/workflow.md)에서 역할과 검토 과정을 확인할 수 있다.
- 다음 단계에도 개발 로그에 변경 이유, 재현 절차, 검증 결과와 남은 한계를 기록한다. 설계 선택이 달라지면 기존 결정에 후속 문서를 연결한다.
