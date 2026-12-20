const shots = [
  ['中景 · 缓慢推近', '暖色背景改为浅鼠尾草绿。保持随行杯居中，镜头由中景向前平稳推进，杯身标识与杯盖清晰可见。'],
  ['特写 · 横向移动', '切至杯身近景，镜头从左向右移动并小幅推进，深绿色杯套的标识保持清晰，保留柔和的侧光。'],
  ['全景 · 拉远定格', '镜头回到正面，慢慢拉远至完整杯身入画。杯子稳定落在绿色台面中央，画面停在产品全貌。'],
];
const source = document.querySelector<HTMLVideoElement>('#sampleSource')!;
const final = document.querySelector<HTMLVideoElement>('#sampleFinal')!;
const play = document.querySelector<HTMLButtonElement>('#samplePlay')!;
const seek = document.querySelector<HTMLInputElement>('#sampleSeek')!;
const list = document.getElementById('sampleShots')!;
const refs = [new URL('./sample/ref1.jpg', import.meta.url), new URL('./sample/ref2.jpg', import.meta.url), new URL('./sample/ref3.jpg', import.meta.url)];
let active = -1;
function highlight(time: number) {
  const index = Math.min(2, Math.floor(time / 3));
  if (index === active) return;
  active = index;
  document.getElementById('samplePrompt')!.textContent = shots[index][1];
  Array.from(list.children).forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
}
function jump(time: number) {
  source.currentTime = final.currentTime = time;
  seek.value = String(time);
  highlight(time);
}
shots.forEach(([title], i) => {
  const button = document.createElement('button');
  button.className = 'btn sample-shot';
  button.innerHTML = `<img src="${refs[i]}" alt="第 ${i+1} 镜参考图">第 ${i+1} 镜　${title}<span class="muted">0${i*3} – 0${(i+1)*3} 秒</span>`;
  button.onclick = () => jump(i * 3);
  list.appendChild(button);
});
highlight(0);
function start() {
  if (source.ended) jump(0);
  play.disabled = true;
  play.textContent = '加载中…';
  void Promise.all([source.play(), final.play()]).catch(() => {
    source.pause();
    final.pause();
    if (play.offsetWidth) play.textContent = '播放失败，请重试';
  }).finally(() => { play.disabled = false; });
}
play.onclick = () => source.paused ? start() : source.pause();
source.onplay = () => { play.textContent = '暂停'; };
source.onpause = () => { final.pause(); if (!play.textContent?.includes('失败')) play.textContent = '同步播放'; };
source.ontimeupdate = () => {
  seek.value = String(source.currentTime);
  highlight(source.currentTime);
  if (Math.abs(final.currentTime - source.currentTime) > 0.12) final.currentTime = source.currentTime;
};
seek.oninput = () => jump(Number(seek.value));
document.getElementById('sampleReset')!.onclick = () => { jump(0); start(); };
