// GitHub Pages 등 다른 주소에서 이 화면을 열 때 연결할 서버(Cloudflare Worker) 주소.
// - Worker 주소(https://proman.samdori93.workers.dev)로 직접 접속하면 같은 주소의 서버를 사용합니다.
// - 로컬 테스트 서버(npm run dev → http://localhost:8787)에 붙이려면 화면 오른쪽 위 [서버 상태] 버튼에서 바꿀 수 있습니다.
window.PROMAN_CONFIG = {
  apiBase: 'https://proman.samdori93.workers.dev',
};
