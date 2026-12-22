/**
 * Stock Analytics Skill V3.0
 * 基于 stock-sdk 的股市投资分析助手
 */

// SDK 封装
export {
  getSDK,
  getQuotes,
  getFundQuotes,
  getHKQuotes,
  getUSQuotes,
  getKline,
  searchStock
} from './data/sdk'

// 股息率计算
export { getDividendYield, getDividendYields } from './data/dividend'
export type { DividendYieldResult } from './data/dividend'

// 输出格式化
export {
  formatStockQuote,
  formatFundQuote,
  formatDividendYield,
  formatAndOutputStocks,
  formatAndOutputFunds,
  formatAndOutputDividends,
  outputData
} from './cli/format'
export type {
  FormattedStock,
  FormattedFund,
  FormattedDividend,
  FormattedData
} from './cli/format'
