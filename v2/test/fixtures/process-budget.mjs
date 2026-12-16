// 任务单 C73：起子进程的集成用例，时限只防挂死，不衡量速度。
// 全套并发跑时机器负载高，子进程启动、MCP 往返会慢几倍；时限统一放宽，并可用环境变量调整。
const scale=Math.max(1,Number(process.env.RECRUITING_TEST_TIME_SCALE)||1);
// 单个用例的挂死保护。
export const PROCESS_TEST_TIMEOUT=180000*scale;
// 单次 MCP 调用、子进程往返的挂死保护。
export const PROCESS_CALL_TIMEOUT=60000*scale;
// 按截止时间轮询，直到 probe 返回真值；不按固定次数。
export async function waitUntil(probe,{timeoutMs=PROCESS_CALL_TIMEOUT,intervalMs=25}={}){
 const deadline=Date.now()+timeoutMs;
 for(;;){
  const value=await probe();
  if(value)return value;
  if(Date.now()>=deadline)return value;
  await new Promise(resolve=>setTimeout(resolve,intervalMs));
 }
}
