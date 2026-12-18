# AI응용SW과 프로젝트 갤러리 (proMan)

분당융합기술교육원 **AI응용소프트웨어과** 학생들이 기수별(예: 26년 1기, 26년 2기 — 1년 2기수) 프로젝트를 자유롭게 등록하고, 서로의 프로젝트를 검색·참고할 수 있는 웹 도구입니다.

- **접속 주소 (어디서나):** https://proman.samdori93.workers.dev
- **GitHub Pages 주소 (같은 서버 사용):** https://samcho93.github.io/proMan/

## 기능

- **회원가입 없이 등록**: 기수 → 등록명(이름/별명) → 프로젝트 주소(깃허브 저장소 · 깃허브 페이지 · 일반 웹사이트) → 분야 → 요약 → 비밀번호(수정·삭제용)
- **일반 웹사이트**: Vercel·Netlify·Notion·개인 도메인 등 공개 사이트도 등록 가능. 웹페이지 내용과 불러오는 스크립트를 읽어 "어떤 사이트 / 주요 내용 / 사용 기술(추정)"으로 간단히 정리
- **README 표시**: 등록한 저장소의 `README.md`를 가져와 보여 주고, 상대 링크·이미지는 GitHub 주소로 연결
- **웹페이지 미리보기**: 깃허브 페이지가 있으면 바로 열거나 화면 안에서 미리보기
- **Claude AI 분석**: README·파일 구성·웹페이지를 읽고 "어떤 프로그램인지 / 주요 기능 / 사용 기술 / 실행 방법 / 참고 포인트"를 정리
- **검색·정렬**: 이름·별명·프로젝트명·기술로 검색, 기수/분야 필터, 추천순(좋아요)·이름순·분야순·기수순·등록순 정렬
- **좋아요(추천)**: 회원가입 없이 브라우저마다 프로젝트당 한 번 누를 수 있고, 좋아요 상위 3개에 "👍 추천" 표시
- **랭킹 TOP 5**: 좋아요 순(프로젝트 기준)·자료 올린 순(등록자 기준) 그래프
- **대문 화면 구성**: 관리자가 한 행당 1~4열을 선택. 1~2열은 랭킹이 오른쪽, 3열 이상은 랭킹이 목록 위로 이동 (좁은 화면에서는 열 수 자동 축소)
- **PDF 자료**: 프로젝트마다 PDF 한 개(20MB 이하)를 올릴 수 있음. 이미 등록한 프로젝트도 **수정**에서 추가·교체·삭제. 목록 카드의 **[PDF]** 버튼을 누르면 별도 화면에서 한 페이지씩 보기(처음·이전·다음·마지막, 쪽 번호 입력, ←/→ 키, 화면 오른쪽·왼쪽 끝 클릭, 밀어서 넘기기, 확대·축소, 전체 화면, 새 창, 다운로드). 상단 팔레트로 **판서**(펜·형광펜·지우개, **부분 확대**(끌어서 고른 영역을 화면 가득 확대), 색·굵기, 되돌리기, 페이지 지우기, 판서 포함 그림 저장) — 판서는 그 브라우저에만 저장
- **접속 기록**: 관리자 페이지에서 접속한 IP·국가·브라우저와 방문, PDF 열람, 차단, 접근 코드 입력, 관리자 로그인을 확인 (90일 보관, 같은 IP의 방문은 10분에 한 번 기록)
- **접근 제한**: 관리자가 허용 IP 대역(교육원 공인 IP)을 정하면 그 안에서는 바로 접속하고, 외부에서는 관리자가 정한 **접근 코드**를 입력해야 접속 (적용 범위: 끄기 / 관리자 페이지만 / 사이트 전체, 확인된 브라우저는 30일 유지, 브리지는 영향 없음)
- **관리자 메뉴**: 기본 비밀번호 `1234`(변경 가능), **기수 추가·삭제**(학생은 관리자가 만든 기수 중에서만 선택, 프로젝트가 있는 기수는 삭제 불가), Claude 브리지 연결 상태·토큰·응답 테스트, 자동 분석, 재분석, 모든 프로젝트 수정·삭제
- **서버 꺼짐 안내**: 서버에 연결할 수 없으면 "서버가 켜져 있지 않습니다"를 표시하고 10초마다 다시 연결

## Cloudflare D1 무료 한도

무료 요금제는 **계정 전체(두 사이트 합산)** 하루 읽기 500만 행·쓰기 10만 행입니다 (매일 UTC 0시 = 한국 오전 9시 초기화).

- 열어 둔 화면은 30초마다 가벼운 상태 확인(`/api/health`)만 하고, 서버의 변경 표시(`dataVer`)가 바뀌었을 때만 목록 전체를 다시 받습니다.
- 30분 넘게 아무 조작이 없는 화면은 5분 간격으로, 숨겨진 탭은 확인하지 않습니다.
- 사용량 확인: Cloudflare 대시보드 > Storage & Databases > D1 > 데이터베이스 > Metrics, 또는 `npx wrangler d1 insights proman --timePeriod 1d --sort-by reads`

## 기술·링크 공유

- 상단 **기술·링크** 메뉴: 학생이 프로젝트를 하며 알게 된 기술·자료 링크를 올리는 게시판 (등록 즉시 공개).
- 제목 + 링크 또는 설명, 태그(최대 5개), 등록명, 비밀번호. 수정·삭제는 비밀번호 또는 관리자 로그인으로.
- 공개 웹 주소(http/https)만 받고, 태그·검색으로 찾을 수 있습니다.
- 대문의 랭킹 박스 아래에 새로 공유된 글 2개를 보여 줍니다 (3열 이상 화면에서는 랭킹 오른쪽).

## 두 번째 사이트 (proman2)

같은 코드로 다른 과정을 따로 운영합니다. 데이터베이스(D1 `proman2`)·관리자 비밀번호·브리지 토큰이 모두 따로입니다.

- **주소:** https://proman2.samdori93.workers.dev
- **기수 표기:** `26년 상반기 / 26년 하반기` (설정 `TERM_STYLE = "half"`)
- **설정 파일:** `wrangler.proman2.toml` — 배포는 `npm run deploy:2` (첫 사이트는 `npm run deploy`)
- **사이트 이름·기관·과정 이름:** 관리자 페이지 > **사이트 정보**에서 변경 (상단 제목, 탭 제목, 안내문, Claude 분석 요청에 사용)
- **브리지:** `start-bridge2.bat` 또는 `npm run bridge:2` (설정은 `bridge/config-proman2.json`에 따로 저장되어 첫 사이트 브리지와 동시에 실행 가능)
- 코드를 고치면 두 사이트 모두 다시 배포해야 반영됩니다.

## 구조

```
 학생 브라우저 ──https──▶  Cloudflare Worker + D1  (항상 켜진 공개 서버, 웹 화면 + API)
                              ▲
                              │ https (브리지 토큰으로 인증, 5초마다 작업 확인)
                              │
                     관리자 PC: Claude 브리지 (bridge/bridge.js)
                              └─ claude -p  (로컬 Claude CLI로 분석)
```

- **서버**는 Cloudflare Workers에서 돌아가므로 같은 네트워크가 아니어도 어디서나 접속할 수 있습니다.
- **Claude CLI는 Cloudflare에서 실행할 수 없으므로**, 관리자가 자기 PC에서 **브리지**를 실행합니다. 브리지는 서버에서 분석 작업을 받아 `claude`로 분석하고 결과를 올립니다.
- 브리지가 꺼져 있어도 등록·검색·README 보기는 정상 동작하며, 분석 작업만 대기열에 쌓였다가 브리지를 켜면 차례로 처리됩니다.
- Cloudflare의 공유 IP는 GitHub API 한도에 자주 걸립니다. 서버가 README를 못 가져오면 브리지가 관리자 PC에서 대신 가져옵니다. (`GITHUB_TOKEN` 설정 권장, 아래 참고)

```
worker/src/index.js    Cloudflare Worker API (D1 저장소)
worker/src/github.js   GitHub 저장소/README/Pages 정보 수집 (Worker·브리지 공용)
worker/src/prompt.js   분석 프롬프트
bridge/bridge.js       관리자 PC용 Claude 브리지 (의존성 없음)
docs/                  웹 화면 (Worker와 GitHub Pages에서 함께 사용)
start-bridge.bat       Windows에서 더블클릭으로 브리지 실행
wrangler.toml          Cloudflare 설정
```

## 관리자: 브리지 실행

필요: **Node.js 20 이상**, **Claude Code CLI**(`claude`)가 설치·로그인된 PC

1. 관리자 페이지(오른쪽 위 **관리자**)에 로그인 → **Claude 브리지** → **브리지 토큰 만들기**
2. 이 저장소를 내려받은 폴더에서 실행합니다.
   ```powershell
   node bridge/bridge.js --server https://proman.samdori93.workers.dev --token <브리지 토큰>
   ```
   또는 `start-bridge.bat`을 더블클릭하고 서버 주소와 토큰을 입력합니다. 입력한 값은 `bridge/config.json`에 저장되어(Git에는 안 올라감) 다음부터는 바로 연결됩니다.
3. 창을 켜 두는 동안 관리자 페이지에 **연결됨 · 분석 가능**으로 표시되고, **응답 테스트**로 Claude 연결을 확인할 수 있습니다. 끄려면 Ctrl+C.

브리지 옵션: `--claude <경로>`(claude 명령 위치), 환경 변수 `GITHUB_TOKEN`(README 대신 가져올 때 사용).
토큰이 노출되면 관리자 페이지에서 **토큰 다시 만들기**를 누르세요.

## 서버 배포 / 개발 (Cloudflare)

```powershell
npm install
npx wrangler login          # 최초 1회
npx wrangler deploy         # 배포 → https://proman.<계정>.workers.dev
npm run dev                 # 로컬 테스트 서버 http://localhost:8787 (로컬 D1)
```

- 테이블은 첫 요청 때 자동으로 만들어집니다. 처음 관리자 비밀번호는 `1234`입니다.
- **GitHub 토큰(권장)**: 권한이 하나도 없는 fine-grained 토큰을 만들어 등록하면 README 수집 한도가 크게 늘어납니다.
  ```powershell
  npx wrangler secret put GITHUB_TOKEN
  ```
- PDF는 R2 없이 D1에 1MB 조각으로 나눠 저장합니다. (D1 무료 용량 5GB 안에서 사용)
- 접근 코드를 잊어 외부에서 관리자 페이지에 못 들어가면, 교육원 내부(허용 대역)에서 접속하거나 아래 명령으로 접근 제한을 끕니다.
  ```powershell
  npx wrangler d1 execute proman --remote --command "UPDATE settings SET value='off' WHERE key='access_scope'"
  ```
- 데이터 백업: `npx wrangler d1 export proman --remote --output backup.sql`

## 보안

- 프로젝트·관리자 비밀번호는 PBKDF2(SHA-256)로 해시하여 저장합니다.
- 등록 주소는 공개 웹 주소(http/https)만 허용하며, `localhost`·IP 주소·사설 도메인(`.local`)은 막습니다.
- 브리지 API는 관리자가 발급한 토큰으로만 호출할 수 있습니다.
- README 내용은 Claude에게 "분석 자료"로만 전달되며, Claude CLI는 빈 임시 폴더에서 실행됩니다.
