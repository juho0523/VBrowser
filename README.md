# VBrowser

브라우저 안에 브라우저를 여러 개 켜는 버추얼 브라우저. VM처럼 게스트 브라우저(VB)를 그룹 단위로 만들고, 각 VB는 자기 세션을 따로 가진다.

## 구조

```
총괄 Muse (호스트, 상시 패널)
 ├─ VB 1 (그룹, 세션 격리, Muse 확장)
 │   ├─ 창 1
 │   ├─ 창 2
 │   └─ 창 3
 ├─ VB 2
 │   └─ 창들...
 └─ VB 3
```

- **총괄 Muse**: 호스트 창 왼쪽에 상시 떠 있는 패널. 자기 세션을 따로 갖고, 모든 VB를 볼 수 있는 위치다.
- **VB(버추얼 브라우저)**: 그룹 단위. VB마다 세션 파티션이 분리돼 쿠키·로그인·스토리지가 섞이지 않는다. 각 VB에 Muse 브라우저 확장을 따로 로딩한다.
- **창**: VB 안에 여러 개 띄울 수 있다. 같은 VB의 창들은 세션을 공유한다.
- VB 안의 Muse는 자기 VB의 창들만 조작하고, 총괄 Muse는 전체를 총괄한다. 총괄이 VB들을 실제로 조작하는 통로는 호스트가 여는 인터페이스로 다음 단계에서 구현한다.

## 실행

Node.js가 필요하다.

```bash
npm install
npm start
```

## 확장 프로그램 테스트

1. 앱을 켜면 Chrome/Edge/Brave에 설치된 확장을 자동으로 찾아 상단 목록에 보여준다.
2. Muse 확장을 고르고 **이 확장 불러오기**를 누르면 총괄 패널과 모든 VB 세션에 각각 로딩된다.
3. **확장 UI 열기 (총괄)** / **확장 UI 열기 (VB)**로 확장 UI가 실제로 뜨는지 확인한다.
4. 안 되면 **진단 저장**을 눌러 다운로드 폴더의 `vbrowser-diagnostic-*.txt`를 확인한다.

Electron은 Chrome 확장 API 일부만 지원하므로, 핵심 검증은 Muse 확장이 Electron 게스트에서 실제로 동작하는지다. 동작하면 Electron으로 계속 가고, 안 되면 Chromium 포크를 검토한다.

## 문서

- [아키텍처](docs/architecture.md)
- [요건](docs/requirements.md)
- [로드맵](docs/roadmap.md)
- [개발](docs/development.md)
- [결정 기록](docs/decisions.md)
