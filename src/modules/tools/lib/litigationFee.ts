/**
 * 诉讼费 / 保全费计算 — 100% 移植自 lawtools.top/legalfee.html。
 *
 * 依据:《诉讼费用交纳办法》2007 年 4 月 1 日施行。
 *   - 财产案件按金额分 9 档累进
 *   - 离婚案件:每件 200 元;涉及财产分割超 20 万,超出部分加 0.5%
 *   - 保全费:1000 元以下 30 元;1000-10 万按 1% + 30 元;10 万以上按 0.5%,上限 5000 元
 */

/**
 * 财产案件受理费(元)。
 * @param amountWan 标的额(万元)
 */
export function calculatePropertyFee(amountWan: number): number {
  return Math.floor((propertyFeeUnits(amountWan)+50000)/100000);
}

// 输入万元，先转为分，按千分率分段。单位是千分之一分，合计后才舍入。
function propertyFeeUnits(amountWan:number):number {
  const cents=Math.round(amountWan*1000000);
  if(!Number.isSafeInteger(cents) || cents<0 || cents>1e14) throw new RangeError("请核对标的额");
  let lower=1000000, units=5000000;
  for(const [upperWan,rate] of [[10,25],[20,20],[50,15],[100,10],[200,9],[500,8],[1000,7],[2000,6],[Infinity,5]]){
    if(cents<=lower) break;
    const upper=upperWan*1000000;
    units+=(Math.min(cents,upper)-lower)*rate;
    lower=upper;
  }
  return units;
}

export function propertyFeeToCent(amountWan:number) {
  return Math.floor((propertyFeeUnits(amountWan)+500)/1000)/100;
}

/**
 * 离婚案件受理费(元)。
 * @param splitAmountWan 涉及财产分割的金额(万元),无分割传 0
 * @param hasSplit 是否涉及财产分割
 */
export function calculateDivorceFee(
  splitAmountWan: number,
  hasSplit: boolean,
): number {
  const amount = splitAmountWan * 10000;
  let fee = 200;
  if (hasSplit && amount > 200000) {
    fee += (amount - 200000) * 0.005;
  }
  return Math.round(fee);
}

/**
 * 财产保全费(元)— 上限 5000 元。
 * @param amountWan 保全标的额(万元)
 */
export function calculatePreservationFee(amountWan: number): number {
  const amount = amountWan * 10000;
  if (amount <= 1000) return 30;
  if (amount <= 100000) {
    return Math.min(Math.round(30 + (amount - 1000) * 0.01), 5000);
  }
  return Math.min(
    Math.round(30 + 99000 * 0.01 + (amount - 100000) * 0.005),
    5000,
  );
}

/** 元数 → "X.YZ 万元" 或 "X 元" */
export function formatFeeYuan(yuan: number): string {
  if (yuan >= 10000) {
    return yuan.toLocaleString("zh-CN",{maximumFractionDigits:2})+" 元（"+(yuan/10000).toFixed(2)+" 万元）";
  }
  return yuan + " 元";
}
