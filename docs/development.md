# 개발

## 실행

```bash
npm install
npm start
```

## 파일

- `main.js`: 호스트 셸 메인 프로세스. VB/창/총괄 패널 관리, 확장 탐지·로딩, 진단 리포트.
- `toolbar.html`: 상단 호스트 UI (VB 줄, 창 줄, 주소창, 확장 선택).
- `preload.js`: 호스트 UI와 메인 프로세스 사이 IPC 통로.

## 작업 방식

- 수정은 GitHub 레포에서 하고, 사용자 PC에서는 `git pull` 후 `npm start`로 확인한다.
- 변경은 한 번에 묶어서 푸시한다. 파일마다 따로 푸시하지 않는다.
- 문법 검사는 `node --check main.js`, `node --check preload.js`.
- Electron 실행 검증은 사용자 PC가 기준이다. 안 되면 앱의 **진단 저장** 파일로 원인을 본다.
