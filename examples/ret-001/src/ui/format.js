'use strict';

const STATUS_LABELS = {
  CHECKING: '资格检查中',
  WAIT_INSPECTION: '等待仓库验货',
  REVIEW: '人工复核中',
  APPROVED: '已批准，等待退款',
  REJECTED: '已拒绝',
  REFUNDING: '退款处理中',
  RECONCILE: '退款对账中',
  REFUNDED: '退款已完成',
};

const NEXT_ACTION_LABELS = {
  WAIT_CHECK: '请等待资格检查结果',
  WAIT_INSPECTION: '请等待仓库验货',
  CONTACT_SUPPORT: '客服正在处理，请留意通知',
  WAIT_REFUND: '退款正在处理，请耐心等待',
  DONE: '流程已完成',
  REJECTED: '申请已被拒绝',
};

const EXCEPTION_LABELS = {
  INSPECTION_DISPUTE: '验货争议',
  REFUND_RECONCILE: '退款对账',
};

function formatFen(amountFen) {
  if (typeof amountFen !== 'number' || !Number.isInteger(amountFen) || amountFen < 1) {
    return '—';
  }
  const yuan = Math.floor(amountFen / 100);
  const cents = String(amountFen % 100).padStart(2, '0');
  return '¥' + yuan + '.' + cents;
}

function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
    ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ' UTC';
}

function statusLabel(status, refundConfirmed = false) {
  if (status === 'REFUNDED' && refundConfirmed !== true) return '等待渠道确认';
  return STATUS_LABELS[status] || status || '未知状态';
}

function nextActionLabel(nextAction) {
  return NEXT_ACTION_LABELS[nextAction] || '—';
}

function exceptionLabel(type) {
  return EXCEPTION_LABELS[type] || type || '未知异常';
}

/**
 * 退款展示判定：仅在确认成功时展示到账成功文案；其余一律展示处理中/对账中。
 * 依赖契约 mayShowRefundSuccess(status, refundConfirmed)。
 */
function refundDisplayStatus(view, mayShowRefundSuccess) {
  if (!view) return { confirmed: false, text: '退款细节加载中' };
  if (mayShowRefundSuccess(view.status, view.refundConfirmed)) {
    return { confirmed: true, text: '退款已完成' };
  }
  if (view.status === 'RECONCILE') {
    return { confirmed: false, text: '退款对账中，暂未确认到账' };
  }
  if (view.status === 'REFUNDING' || view.status === 'APPROVED') {
    return { confirmed: false, text: '退款处理中，暂未确认到账' };
  }
  return { confirmed: false, text: '暂无退款结果' };
}

module.exports = {
  formatFen,
  formatTime,
  statusLabel,
  nextActionLabel,
  exceptionLabel,
  refundDisplayStatus,
};
