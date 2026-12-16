import { useState, useEffect, useRef, Fragment } from 'react'
import * as XLSX from 'xlsx-js-style'
import { supabase } from '../lib/supabase'
import { BRANCHES as BRANCH_LIST, BRANCH_NAMES, THECOMMA_BRANCH_NAMES, CORPS, CORP_ORDER, CORP_OF_BRANCH, corpIdOfRecord } from '../lib/branches'
import { buildWorkCalendarHtml } from '../lib/workCalendar'
import { isFirstMonthInsuranceFree, insuranceSkipped, insBaseOf, pensionBase, floor10, bizWithholding } from '../lib/insurance'

const BRANCHES = BRANCH_NAMES   // 집계용 지점 이름 목록
const ALL = '전체 지점'
const THECOMMA = '더콤마 전체'   // 더콤마라운지(카페) 6개 지점만 묶은 보기
// 직원도 15일에 지급하는 지점 — 구복만두는 직원·알바 구분 없이 전원 15일
const PAY15_BRANCHES = BRANCH_LIST.filter(b => b.brand === 'gubok').map(b => b.name)
// 폐업 등으로 여러 달을 한 번에 지급하는 지점 → 이체 보드에서 해당 월들을 사람별로 합산 표시
const MERGE_BRANCHES = { '시흥집': [6, 7] }
// 합산 지점의 '기준월' = 합산 대상 월 중 가장 이른 달(예: 시흥집 → 6월). 합산 결과는 이 달에만 표시한다.
function mergeAnchorMonth(b) { return MERGE_BRANCHES[b] ? Math.min(...MERGE_BRANCHES[b]) : null }
// 합산 지점의 '기준월이 아닌' 합산월 레코드(예: 시흥집 7월)는 관리자 화면에서 숨긴다.
// (6+7월을 6월에 합산해 한 번에 처리하므로, 7월에 또 보이면 중복이라 안 보이게 함)
function isHiddenMergeRecord(r) {
  const months = r && MERGE_BRANCHES[r.branch]
  return !!(months && months.includes(Number(r.month)) && Number(r.month) !== Math.min(...months))
}
// 선택된 필터에 해당하는 지점 이름 목록
function branchesFor(sel) {
  return sel === ALL ? BRANCHES : sel === THECOMMA ? THECOMMA_BRANCH_NAMES : [sel]
}
// 기록용(_recordOnly) 레코드는 관리자 이체·집계 총액에서 제외 (기록은 남되 금액은 다른 직원에 합산됨)
function isRecordOnly(r) { return !!(r && r.work_data && r.work_data._recordOnly) }

// ── 전 지점 통합 관리 대시보드 (재사용 컴포넌트) ──
// manager.js(별도 페이지)와 index.js(메인 앱의 관리자 화면) 양쪽에서 공통 사용.
// 로그인/인증은 부모가 처리. onBack(선택): 상단 뒤로가기 버튼 표시.
export default function ManagerDashboard({ onBack, onOpenEmployee }) {
  const [branch, setBranch] = useState(ALL)   // 기본은 전 지점 통합 대시보드
  const [records, setRecords] = useState([])
  const [loading, setLoading] = useState(true)
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth() + 1)
  const [view, setView] = useState('transfer')      // transfer | summary | monthly
  const [branchMetric, setBranchMetric] = useState('wage')  // 지점별 보기: wage(월급) | major(4대보험) | withhold(원천세)
  const [pivotMetric, setPivotMetric] = useState('net')     // 지점별 월별: net(실지급/이체) | gross(세전 지급액)
  const [yearRecords, setYearRecords] = useState([])        // 지점별 월별용: 그 해 전체(12개월) 레코드
  const [yearLoading, setYearLoading] = useState(false)
  const [trash, setTrash] = useState([])                    // 휴지통(soft delete) 목록
  const [showTrash, setShowTrash] = useState(false)
  const [trashLoading, setTrashLoading] = useState(false)
  const [mergeRecs, setMergeRecs] = useState({})   // { 지점명: [그 지점 합산대상 월 레코드] } — 폐업 등 여러 달 합산 표시용
  const [showPw, setShowPw] = useState(false)       // 지점 비밀번호 표 보기/숨기기
  const [sevOpen, setSevOpen] = useState(false)     // 퇴직금 계산기 팝업
  const [statusMap, setStatusMap] = useState({})    // { [recId]: '작성중'|'수정중'|'확정'|'이체완료'|'보류' }
  const [statusFilter, setStatusFilter] = useState('all')  // all | 작성중 | 수정중 | 확정 | 이체완료 | 보류
  // 지급일 구분: 매니저·직원은 10일, 알바는 15일에 지급한다 (2026-08~)
  const [payDay, setPayDay] = useState('all')   // all | staff(10일) | alba(15일)
  const [noteMap, setNoteMap] = useState({})        // { [recId]: '비고 메모' }
  const [noteUnavailable, setNoteUnavailable] = useState(false)
  const [txMemo, setTxMemo] = useState('')          // 이체 화면 우측 자유 메모 (월별, 브라우저 저장)
  const [memoDirty, setMemoDirty] = useState(false) // 저장 안 된 변경 있음
  const [memoSaved, setMemoSaved] = useState(false) // 방금 저장됨 표시
  const [memoShareOff, setMemoShareOff] = useState(false) // DB(app_kv) 미설정 → 이 컴퓨터에만 저장
  const [txUnavailable, setTxUnavailable] = useState(false)
  const [copiedId, setCopiedId] = useState(null)
  const [editAcctKey, setEditAcctKey] = useState(null)  // 계좌 편집 중인 유닛 key
  const [taxWithDeduct, setTaxWithDeduct] = useState(false)  // 세무사 제출용에 공제·차인지급액까지 넣을지
  const [wcPicked, setWcPicked] = useState({})               // 근무표로 뽑을 사람 (레코드 id → true)
  const [wcOpen, setWcOpen] = useState(false)                // 근무표 인원 고르기 펼침
  const [acctDraft, setAcctDraft] = useState('')        // 편집 입력값
  const [acctSaving, setAcctSaving] = useState(false)
  // 퇴직금 계산
  const [sevBranch, setSevBranch] = useState('')
  const [sevEmps, setSevEmps] = useState([])        // [{name, hire, resign}]
  const [sevEmp, setSevEmp] = useState('')
  const [sevHire, setSevHire] = useState('')
  const [sevResign, setSevResign] = useState('')
  const [sevResult, setSevResult] = useState(null)
  const [sevLoading, setSevLoading] = useState(false)

  // ── 늦게 도착한 옛 응답이 최신 화면을 덮어쓰지 않게 ──
  //   페이지를 열면 '오늘 기준 이번 달'로 한 번 읽고, 곧바로 복원된 연·월로 또 읽는다.
  //   이때 먼저 보낸(이번 달) 응답이 나중에 도착하면 화면 제목은 9월인데 내용은 10월이
  //   되어버렸다. 10월 자료가 있는 지점만 보여서 "지점이 몇 개 사라졌다"로 보이던 원인.
  const loadSeq = useRef(0)
  async function load() {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      let q = supabase.from('payroll').select('*').eq('year', year).eq('month', month)
      if (branch === THECOMMA) q = q.in('branch', THECOMMA_BRANCH_NAMES)   // 더콤마 6개 지점 한 번에
      else if (branch !== ALL) q = q.eq('branch', branch)
      const { data, error } = await q
        .order('branch', { ascending: true })
        .order('emp_name', { ascending: true })
      if (error) throw error
      if (seq !== loadSeq.current) return   // 그 사이 더 최근 요청이 떠났다 → 이 응답은 버린다
      // 휴지통 제외 + 합산 지점의 비기준월(시흥집 7월 등) 숨김 → 합산은 기준월(6월)에만 표시
      setRecords((data || []).filter(r => !r.deleted_at && !isHiddenMergeRecord(r)))
    } catch (e) {
      console.error('데이터 로드 오류:', e.message)
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }

  useEffect(() => { load() }, [branch, year, month])

  // ── 마지막으로 보던 연·월·지점 기억 ──
  //   관리자 페이지는 열 때마다 '오늘 기준 이번 달'로 초기화됐다. 그래서 7월 급여를
  //   이체완료로 찍고 로그아웃 후 다시 오면 화면이 8월로 열려 "이체완료가 풀렸다"처럼
  //   보였다(데이터는 DB에 그대로 있음). 마지막 보던 화면을 복원해 이 혼동을 없앤다.
  const viewRestored = useRef(false)
  useEffect(() => {
    try {
      const y = Number(localStorage.getItem('admin_last_year'))
      const m = Number(localStorage.getItem('admin_last_month'))
      const b = localStorage.getItem('admin_last_branch')
      if (y >= 2020 && y <= 2100) setYear(y)
      if (m >= 1 && m <= 12) setMonth(m)
      if (b) setBranch(b)
    } catch (e) {}
    viewRestored.current = true
  }, [])
  useEffect(() => {
    if (!viewRestored.current) return   // 복원 전(초기 기본값)에는 저장하지 않음
    try {
      localStorage.setItem('admin_last_year', String(year))
      localStorage.setItem('admin_last_month', String(month))
      localStorage.setItem('admin_last_branch', branch)
    } catch (e) {}
  }, [year, month, branch])

  // ── 합산 지점(폐업 등): 지정한 월들의 레코드를 미리 불러온다 (이체 보드에서 사람별 합산 표시) ──
  useEffect(() => {
    const brs = Object.keys(MERGE_BRANCHES)
    if (!brs.length) return
    let cancelled = false
    ;(async () => {
      const out = {}
      for (const b of brs) {
        const { data } = await supabase.from('payroll').select('*')
          .eq('branch', b).eq('year', year).in('month', MERGE_BRANCHES[b])
        out[b] = (data || []).filter(r => !r.deleted_at)
      }
      if (!cancelled) setMergeRecs(out)
    })()
    return () => { cancelled = true }
  }, [year, month, branch])

  // ── 지점별 월별: 그 해 전체(12개월) 레코드 로드 ──
  useEffect(() => {
    if (view !== 'monthly') return
    let cancelled = false
    ;(async () => {
      setYearLoading(true)
      try {
        const { data, error } = await supabase.from('payroll').select('*').eq('year', year)
        // 휴지통 제외 + 합산 지점 비기준월(시흥집 7월 등) 숨김 → 월별 표에서도 7월 시흥 안 보이게
        if (!error && !cancelled) setYearRecords((data || []).filter(r => !r.deleted_at && !isHiddenMergeRecord(r)))
      } catch (e) { console.error('연간 데이터 로드 오류:', e.message) }
      finally { if (!cancelled) setYearLoading(false) }
    })()
    return () => { cancelled = true }
  }, [view, year])

  async function deleteRecord(id, name) {
    if (confirm(`${name} 님의 기록을 삭제하시겠습니까?\n(휴지통으로 이동 · 30일간 되살리기 가능)`)) {
      const target = records.find(r => r.id === id)
      // 소프트 삭제: deleted_at 표시 (컬럼 없으면 하드 삭제로 폴백)
      let { error } = await supabase.from('payroll').update({ deleted_at: new Date().toISOString() }).eq('id', id)
      if (error && /column|deleted_at|schema cache|could not find/i.test(`${error.message} ${error.details || ''}`)) {
        ({ error } = await supabase.from('payroll').delete().eq('id', id))
      }
      if (error) { alert('삭제 실패'); return }
      // 수정 이력 기록 (실패해도 무시 — 조회는 각 지점 페이지에서)
      try {
        fetch('/api/log', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            branch: target?.branch || branch, actor: '관리자', emp_name: name,
            year: target?.year, month: target?.month, action: '삭제',
            detail: `관리자 페이지에서 ${target?.year}년 ${target?.month}월 레코드 삭제`,
          }),
        }).catch(() => {})
      } catch (e) {}
      load()
    }
  }

  // ── 휴지통(soft delete) ──
  async function loadTrash() {
    setTrashLoading(true)
    try {
      const { data, error } = await supabase.from('payroll').select('*')
        .not('deleted_at', 'is', null).order('deleted_at', { ascending: false }).limit(200)
      if (error) throw error
      setTrash(data || [])
    } catch (e) {
      console.error('휴지통 로드 오류:', e.message)
      alert('휴지통을 불러오지 못했어요.\nSupabase 에 deleted_at 컬럼을 먼저 추가해야 합니다.')
    } finally { setTrashLoading(false) }
  }
  function toggleTrash() { const n = !showTrash; setShowTrash(n); if (n) loadTrash() }
  async function restoreRecord(r) {
    if (!confirm(`${r.emp_name} (${r.year}년 ${r.month}월 · ${r.branch}) 을(를) 되살릴까요?`)) return
    const { error } = await supabase.from('payroll').update({ deleted_at: null }).eq('id', r.id)
    if (error) { alert('되살리기 실패'); return }
    loadTrash(); load()
  }
  async function purgeRecord(r) {
    if (!confirm(`${r.emp_name} (${r.year}년 ${r.month}월) 을(를) 완전 삭제할까요?\n이건 되돌릴 수 없어요.`)) return
    const { error } = await supabase.from('payroll').delete().eq('id', r.id)
    if (error) { alert('완전 삭제 실패'); return }
    loadTrash()
  }

  function fmt(n) { return Math.round(n || 0).toLocaleString('ko-KR') }

  // ── 옛 스냅샷 보정(표시용) ──
  function fixBasic(r) {
    if (r.emp_type === '직원' && !(r.basic_pay > 0) && r.hourly_wage > 0) {
      return Math.round(r.hourly_wage * 209)
    }
    return r.basic_pay || 0
  }
  // 과거 확정 금액(엑셀 이관): work_data._fixedNet 이 있으면 그 금액을 그대로 이체액으로 표시(공제 재계산 안 함)
  function isFixed(r) { return !!(r && r.work_data && r.work_data._fixedNet != null) }
  function fixGrand(r) {
    if (isFixed(r)) return Number(r.work_data._fixedNet) || 0
    const b = fixBasic(r)
    if (b === (r.basic_pay || 0)) return r.grand_total || 0
    return b
      + (r.weekly_holiday_pay || 0) + (r.overtime_pay || 0) + (r.night_pay || 0)
      + (r.holiday_pay || 0) + (r.holiday_overtime_pay || 0) + (r.holiday_night_pay || 0)
  }

  // ── 공제: 4대보험 / 원천세 분리 (2026 요율, 근로자 부담분) — 메인 앱과 동일 ──
  // ── 4대보험 회사(사업주) 부담분 ──
  //   국민연금·건강보험·장기요양은 근로자와 같은 요율, 고용보험은 실업급여(0.9%)에
  //   고용안정·직업능력개발(150인 미만 0.25%)이 더 붙고, 산재보험은 전액 회사 부담이다.
  //   ※ 산재 요율은 업종·사업장마다 다름 → 고지서 요율이 다르면 아래 숫자만 고치면 된다.
  const RATE_ACCIDENT = 0.010      // 산재보험 1.0% (음식점업 기준 · 전액 회사 부담)
  const RATE_EMP_STABLE = 0.0025   // 고용안정·직업능력개발 0.25% (150인 미만 · 회사만)
  //   공제 기준은 근로자 부담분(recMajorIns)과 같다 — 3.3%로 뗀 달은 없음, 입사 첫 달 미부과, 보수월액 우선.
  // 고용보험 과세 추가액(work_data._empTaxableAdd): 다른 기록으로 나눠 입력했지만 세무사가 이 사람 급여에 합쳐
  //   신고한 금액 (예: 김현준P3 알바분 572,400 → 김현준 고용보험은 3,628,875 기준). 그 달만.
  function empAddOf(r) { return Math.max(0, Math.round(Number((r && r.work_data || {})._empTaxableAdd) || 0)) }
  function recMajorInsCompany(r) {
    if (isFixed(r)) return 0
    if (recDedType(r) !== '4대') return 0
    const taxable = fixGrand(r)
    const free = (r.emp_type === '직원' && isFirstMonthInsuranceFree(r.year, r.month, r.hire_date)) || insuranceSkipped(r.work_data)
    const ib = insBaseOf(r.work_data, taxable)
    const pension    = free ? 0 : floor10(pensionBase(ib.pension, r.year, r.month) * 0.0475, r.year, r.month, !!(r.work_data || {})._legacyRound)
    const health     = free ? 0 : floor10(ib.health * 0.03595, r.year, r.month, !!(r.work_data || {})._legacyRound)
    const care       = free ? 0 : floor10(health * 0.1314, r.year, r.month, !!(r.work_data || {})._legacyRound)
    const employment = floor10((taxable + empAddOf(r)) * (0.009 + RATE_EMP_STABLE), r.year, r.month, !!(r.work_data || {})._legacyRound)
    const accident   = Math.floor((taxable + empAddOf(r)) * RATE_ACCIDENT / 10) * 10
    return pension + health + care + employment + accident
  }
  // 그 달만 공제 방식을 바꾼 경우(work_data._dedType) — 신분은 직원 그대로, 공제만 3.3%.
  //   지점 화면 calcDeductions 와 같은 기준이라야 이체액·명세서가 어긋나지 않는다.
  function recDedType(r) {
    const v = r && r.work_data && r.work_data._dedType
    if (v === '4대' || v === '3.3') return v
    return r && r.emp_type === '직원' ? '4대' : '3.3'
  }
  function recMajorIns(r) {   // 4대보험 (직원만)
    if (isFixed(r)) return 0   // 과거 확정 금액은 이미 net → 공제 없음
    if (recDedType(r) !== '4대') return 0
    const taxable = fixGrand(r)
    // 입사 첫 달(1일 입사 제외)은 국민연금·건강보험·장기요양 미부과 — 고용보험만
    const free = (r.emp_type === '직원' && isFirstMonthInsuranceFree(r.year, r.month, r.hire_date)) || insuranceSkipped(r.work_data)
    const ib = insBaseOf(r.work_data, taxable)      // 신고된 보수월액이 있으면 그 금액으로
    const pension    = free ? 0 : floor10(pensionBase(ib.pension, r.year, r.month) * 0.0475, r.year, r.month, !!(r.work_data || {})._legacyRound)
    const health     = free ? 0 : floor10(ib.health * 0.03595, r.year, r.month, !!(r.work_data || {})._legacyRound)
    const care       = free ? 0 : floor10(health * 0.1314, r.year, r.month, !!(r.work_data || {})._legacyRound)
    const employment = floor10((taxable + empAddOf(r)) * 0.009, r.year, r.month, !!(r.work_data || {})._legacyRound)
    return pension + health + care + employment
  }
  // 세무사 확정 소득세·지방세 (work_data._incomeTaxFix / _localTaxFix) — 중도퇴사 연말정산 환급처럼 음수일 수 있음
  function taxFixOf(r, which, dflt) {
    const v = ((r && r.work_data) || {})[which === 'local' ? '_localTaxFix' : '_incomeTaxFix']
    return (v === undefined || v === null || v === '') ? dflt : Math.round(Number(v) || 0)
  }
  function recWithholding(r) {   // 원천세 (직원: 소득세+지방세 / 알바: 3.3%) + 소급 소득세
    if (isFixed(r)) return 0   // 과거 확정 금액은 이미 net → 공제 없음
    const retro = Number(r.retro_income_tax) || 0   // 소급 소득세 (개인 화면과 동일하게 원천세에 포함)
    const taxable = fixGrand(r)
    if (recDedType(r) === '4대') {
      const incomeTax = taxFixOf(r, 'income', r.income_tax || 0)
      const localTax  = taxFixOf(r, 'local', floor10(incomeTax * 0.1, r.year, r.month, !!(r.work_data || {})._legacyRound))
      return incomeTax + localTax + retro
    }
    // 사업소득 원천징수 3.3% — 9월분부터 세무사 방식(10원 미만 절사), 그 전 달은 예전 방식 그대로
    const w = bizWithholding(taxable, r.year, r.month)
    return w.tax + w.local + retro  // 3.3% + 소급
  }
  function recDeduction(r) { return recMajorIns(r) + recWithholding(r) }
  // ── 공단 정산·기타공제 ── 세무사 대장 2번째 줄에 들어가는 값 (우리가 계산할 수 없는 값)
  //   work_data._adjPension / _adjHealth / _adjCare / _adjEmp / _adjEtc 에 적어두면
  //   대장에 그대로 찍히고 공제합계에도 더해진다. 환급이면 음수로 적는다.
  function recAdj(r) {
    const wd = (r && r.work_data) || {}
    const n = k => Math.round(Number(wd[k]) || 0)
    const a = { pension: n('_adjPension'), health: n('_adjHealth'), care: n('_adjCare'),
                employment: n('_adjEmp'), etc: n('_adjEtc') }
    a.total = a.pension + a.health + a.care + a.employment + a.etc
    return a
  }

  // ── 공제 항목별 내역 ── 세무사 제출용 '공제 포함' 대장에서 칸마다 적는다 (합계는 위 함수들과 동일)
  function recDedDetail(r) {
    const zero = { pension: 0, health: 0, care: 0, employment: 0, incomeTax: 0, localTax: 0, bizTax: 0, bizLocal: 0, retro: 0, adj: { pension: 0, health: 0, care: 0, employment: 0, etc: 0, total: 0 }, total: 0 }
    if (isFixed(r)) return zero
    const g = fixGrand(r)
    const retro = Number(r.retro_income_tax) || 0
    if (recDedType(r) === '4대') {
      const free = (r.emp_type === '직원' && isFirstMonthInsuranceFree(r.year, r.month, r.hire_date)) || insuranceSkipped(r.work_data)
      const ib = insBaseOf(r.work_data, g)
      const pension    = free ? 0 : floor10(pensionBase(ib.pension, r.year, r.month) * 0.0475, r.year, r.month, !!(r.work_data || {})._legacyRound)
      const health     = free ? 0 : floor10(ib.health * 0.03595, r.year, r.month, !!(r.work_data || {})._legacyRound)
      const care       = free ? 0 : floor10(health * 0.1314, r.year, r.month, !!(r.work_data || {})._legacyRound)
      const employment = floor10((g + empAddOf(r)) * 0.009, r.year, r.month, !!(r.work_data || {})._legacyRound)
      const incomeTax  = taxFixOf(r, 'income', r.income_tax || 0)
      const localTax   = taxFixOf(r, 'local', floor10(incomeTax * 0.1, r.year, r.month, !!(r.work_data || {})._legacyRound))
      const adj = recAdj(r)
      return { ...zero, pension, health, care, employment, incomeTax, localTax, retro, adj,
        total: pension + health + care + employment + incomeTax + localTax + retro + adj.total }
    }
    const w33 = bizWithholding(g, r.year, r.month)   // 9월분부터 10원 미만 절사, 그 전 달은 예전 방식
    const bizTax = w33.tax, bizLocal = w33.local
    return { ...zero, bizTax, bizLocal, retro, total: bizTax + bizLocal + retro }
  }
  // 식대 일할: 직원 중도 입·퇴사면 근무일 비례로 식대도 줄임 (개인 화면과 동일) — 만근/알바는 그대로
  function recProrationRatio(r) {
    if (r.emp_type !== '직원') return 1
    const y = Number(r.year), m = Number(r.month)
    if (!y || !m) return 1
    const monthDays = new Date(y, m, 0).getDate()
    const mStart = new Date(y, m - 1, 1), mEnd = new Date(y, m - 1, monthDays)
    const pd = s => { const x = String(s || '').match(/(\d{4})-(\d{1,2})-(\d{1,2})/); return x ? new Date(+x[1], +x[2] - 1, +x[3]) : null }
    const hire = pd(r.hire_date), resign = pd(r.resign_date)
    if (hire && hire > mEnd) return 0
    if (resign && resign < mStart) return 0
    const start = (hire && hire > mStart) ? hire : mStart
    const end = (resign && resign < mEnd) ? resign : mEnd
    if (end < start) return 0
    if ((!hire || hire <= mStart) && (!resign || resign >= mEnd)) return 1
    return (Math.round((end - start) / 86400000) + 1) / monthDays
  }
  // 근무일수: work_data 의 날짜 항목 중 실제로 일한 날(근무시간 > 0)만 센다.
  // (_로 시작하는 키는 메타데이터 · 결/공/연 은 근무일 아님) — 지점 화면 calcTotal 과 같은 기준
  function recWorkDays(r) {
    const wd = r && r.work_data
    if (!wd) return 0
    let n = 0
    for (const [k, d] of Object.entries(wd)) {
      if (k.startsWith('_') || !d || typeof d !== 'object') continue
      if (d.type === '결' || d.type === '공' || d.type === '연') continue
      const h = (d.daytimeH || 0) + (d.nightH || 0) + (d.overtimeH || 0)
        + (d.holidayDaytimeH || 0) + (d.holidayNightH || 0) + (d.holidayOtH || 0)
      if (h > 0) n++
    }
    return n
  }
  // 식대: 하루 얼마(_mealPerDay)로 설정된 사람은 "근무일수 × 하루 식대"(비과세 20만원 한도),
  // 그 외에는 월 식대 × 일할 비율. → 지점 화면과 금액이 어긋나지 않게 한다.
  function recMeal(r) {
    const perDay = Math.max(0, Number(r && r.work_data && r.work_data._mealPerDay) || 0)
    if (perDay > 0) return Math.min(200000, Math.round(perDay * recWorkDays(r)))
    // _probMeal: 수습 감액(_probationPct)을 식대에도 적용 (지점 화면과 동일)
    const pp = Number(r && r.work_data && r.work_data._probationPct) || 0
    const pm = (r && r.emp_type === '직원' && r.work_data && r.work_data._probMeal && pp > 0) ? pp / 100 : 1
    // _mealAttend: 출근일 기준 일할 = 월 식대 × (재직일 − 결근일) ÷ 그 달 일수 (지점 화면과 동일)
    if (r && r.emp_type === '직원' && r.work_data && r.work_data._mealAttend) {
      const md = new Date(Number(r.year), Number(r.month), 0).getDate() || 30
      const active = Math.round(recProrationRatio(r) * md)
      const absent = Object.entries(r.work_data).filter(([k, d]) => !k.startsWith('_') && d && d.type === '결').length
      return Math.round((Number(r.meal_allowance) || 0) * pm * Math.max(0, active - absent) / md)
    }
    // _mealFlat: 중도 입·퇴사여도 식대는 일할하지 않고 정액 전액 (지점 화면과 동일)
    if (r && r.work_data && r.work_data._mealFlat) return Math.round((Number(r.meal_allowance) || 0) * pm)
    return Math.round((Number(r.meal_allowance) || 0) * pm * recProrationRatio(r))
  }
  function recNet(r) { return fixGrand(r) + recMeal(r) - recDeduction(r) }
  // ── 근태공제(결근·조퇴·수동차감) — 지점 화면 calcTotal 과 같은 기준. 직원 고정급만 ──
  //   급여대장에는 '기본급(차감 전)'과 '근태공제'를 나눠 적어야 해서 되돌려 계산한다.
  function recAttendanceCut(r) {
    if (r.emp_type !== '직원' || r.salary_type === 'actual' || isFixed(r)) return 0
    const wd = r.work_data || {}
    const w = r.salary_type === 'monthly'
      ? Math.round(((Number(r.monthly_salary) || 0) - (Number(r.meal_allowance) || 0)) / 209)
      : (Number(r.hourly_wage) || 0)
    let absentDays = 0, earlyH = 0
    const weeks = new Set()
    for (const [k, d] of Object.entries(wd)) {
      if (k.startsWith('_') || !d || typeof d !== 'object') continue
      if (d.type === '결') {
        absentDays++
        const m = String(k).match(/(\d{4})-(\d{1,2})-(\d{1,2})/)
        if (m) {
          const dt = new Date(+m[1], +m[2] - 1, +m[3])
          const first = new Date(dt.getFullYear(), 0, 1)
          weeks.add(Math.ceil(((dt - first) / 86400000 + first.getDay() + 1) / 7))
        }
        continue
      }
      if (d.type === '공' || d.type === '연') continue
      earlyH += Number(d.earlyH) || 0
    }
    const manualH = Number((wd._deduct || {}).hours) || 0
    return Math.round((absentDays * 8 + weeks.size * 8) * w) + Math.round(earlyH * w) + Math.round(manualH * w)
  }
  // 앱의 '추가 지급(소급)' — grand_total 에만 들어 있고 항목 칸엔 없다. 급여대장에선 연장근로수당에 넣는다.
  function recRetroPay(r) { return Number((r.work_data || {})._retroPay) || 0 }
  // 퇴직금: 4대보험·근로소득세 공제 대상이 아니며(퇴직소득세 별도), 입력된 금액 그대로 이체액에 더한다.
  function recSeverance(r) { return Number(r.severance_pay) || 0 }
  // 지난달 미이체분: 이미 그 달 대장으로 신고는 끝났는데 돈만 덜 보낸 경우(세후 금액).
  //   이번 달 이체에만 더하고 세전·공제·대장에는 넣지 않는다 — 넣으면 같은 돈이 두 번 신고된다.
  //   예) 익산 박준형 9/9 근무: 9월 대장엔 포함, 이체는 수정 전 금액으로 나감 → 10월 이체에 차액
  function recPayOnly(r) { return Math.round(Number((r.work_data || {})._payOnly) || 0) }

  // ── 실제 이체(입금)할 금액 = 명세서 '실지급액' (+ 퇴직금 + 지난달 미이체분) ──
  //   실지급 = 세전지급액(grand_total) + 식대(비과세) − 공제총액 + 퇴직금
  //   공제는 직원 = 4대보험(+소득세·지방세) / 알바 = 3.3% 기준 (요약 화면과 동일하게 통일).
  //   → recDeduction(r) 이 직원/알바 구분으로 공제를 계산하므로 그대로 사용한다.
  //   공단 정산·기타공제(recAdj)도 실제로 떼는 돈이라 2026-10분부터 이체액에서 뺀다 (세무사 대장 차인지급액과 일치).
  //   그 전 달은 이미 이체가 끝나 금액이 바뀌면 안 되므로 예전 그대로 둔다 (예: 김현준 9월 기타공제).
  function recAdjForTransfer(r) {
    if (isFixed(r) || recDedType(r) !== '4대') return 0
    return (Number(r.year) * 12 + Number(r.month)) >= 2026 * 12 + 10 ? recAdj(r).total : 0
  }
  function transferAmt(r) { return fixGrand(r) + recMeal(r) - recDeduction(r) - recAdjForTransfer(r) + recSeverance(r) + recPayOnly(r) }

  // ── 이체 상태 (확정 → 이체완료 두 가지만 순환) ──
  const STATUS_ORDER = ['확정', '이체완료']
  const STATUS_LABEL = { '확정': '확정', '이체완료': '이체완료' }

  // records 가 바뀌면 DB 의 transfer_status / transfer_note 로 상태·비고맵 초기화
  // 비고는 이 브라우저(localStorage)에도 저장해, DB 컬럼이 없어도 사라지지 않게 한다
  const notesKey = `payroll_txnotes_${year}_${month}`
  useEffect(() => {
    let stored = {}
    try { stored = JSON.parse(localStorage.getItem(notesKey) || '{}') } catch (e) { stored = {} }
    // 합산 지점(시흥집 6·7월 등)의 레코드도 포함해야 한다. 안 그러면 합산 유닛에 묶인
    // 다른 달 레코드의 상태가 statusMap 에 없어 항상 '확정'으로 취급 → 유닛이 절대
    // '이체완료'가 되지 않고, 클릭해도 되돌아간다.
    const all = [...records]
    for (const b of Object.keys(mergeRecs)) for (const r of (mergeRecs[b] || [])) all.push(r)
    const m = {}, nm = {}
    for (const r of all) {
      m[r.id] = (r.transfer_status === '이체완료') ? '이체완료' : '확정'   // 옛 상태(작성중/보류 등)는 확정으로 정규화
      // DB 값이 있으면 우선, 없으면 이 브라우저에 저장된 값 사용
      nm[r.id] = (r.transfer_note != null && r.transfer_note !== '') ? r.transfer_note : (stored[r.id] || '')
    }
    setStatusMap(m)
    setNoteMap(nm)
  }, [records, mergeRecs, notesKey])

  function txStatus(r) {
    const v = statusMap[r.id]
    return v === '이체완료' ? '이체완료' : '확정'   // 두 상태로만 정규화
  }

  // ── 이체 화면 자유 메모 (월별) ──
  //   1순위: DB(app_kv 테이블) → 모든 컴퓨터에서 공유
  //   2순위: localStorage → DB 준비 전이거나 오프라인일 때 이 컴퓨터에 백업
  const memoKey = `payroll_txmemo_${year}_${month}`   // localStorage 백업 키
  const memoId = `txmemo_${year}_${month}`            // DB(app_kv) 키
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      let local = ''
      try { local = localStorage.getItem(memoKey) || '' } catch (e) {}
      if (!cancelled) { setTxMemo(local); setMemoDirty(false); setMemoSaved(false) }
      // DB 에서 최신값(다른 컴퓨터에서 적은 것 포함) 불러오기
      try {
        const { data, error } = await supabase.from('app_kv').select('value').eq('id', memoId).maybeSingle()
        if (cancelled) return
        if (error) { setMemoShareOff(true); return }
        setMemoShareOff(false)
        const val = (data && typeof data.value === 'string') ? data.value : ''
        setTxMemo(val)
        try { localStorage.setItem(memoKey, val) } catch (e) {}
      } catch (e) { if (!cancelled) setMemoShareOff(true) }
    })()
    return () => { cancelled = true }
  }, [memoId, memoKey])
  function changeTxMemo(val) {
    setTxMemo(val)
    setMemoDirty(true)
    setMemoSaved(false)
  }
  async function saveTxMemo() {
    try { localStorage.setItem(memoKey, txMemo) } catch (e) {}   // 백업
    // DB 저장(공유). 테이블이 없으면 오류 → 이 컴퓨터에만 저장된 상태로 안내
    try {
      const { error } = await supabase.from('app_kv')
        .upsert({ id: memoId, value: txMemo, updated_at: new Date().toISOString() })
      setMemoShareOff(!!error)
    } catch (e) { setMemoShareOff(true) }
    setMemoDirty(false)
    setMemoSaved(true)
    setTimeout(() => setMemoSaved(false), 2000)
  }

  // ── 같은 계좌 = 한 번의 이체로 묶기 ──
  //   한 사람을 직원분 + 별도분(예: 김현준 / 김현준p3)으로 나눠 입력한 경우,
  //   같은 계좌번호면 한 줄로 합쳐 총 이체금액을 보여준다.
  function buildUnits(list) {
    const units = []
    const byAcct = {}
    for (const r of list) {
      const acct = (r.account_number || '').trim()
      if (acct) {
        if (!byAcct[acct]) { byAcct[acct] = { key: 'a:' + acct, recs: [], account: acct }; units.push(byAcct[acct]) }
        byAcct[acct].recs.push(r)
      } else {
        units.push({ key: 'r:' + r.id, recs: [r], account: '' })   // 계좌 미입력은 합치지 않음
      }
    }
    return units
  }
  function unitNames(u) {
    const names = [...new Set(u.recs.map(r => r.emp_name))]
    return names.join(' + ')
  }
  // 합산 지점(폐업 등): 여러 달을 '이름' 기준으로 한 사람으로 묶어 유닛 생성 (계좌는 있는 값 사용)
  function combinedUnitsForMergeBranch(b) {
    const list = (mergeRecs[b] || []).filter(r => !isRecordOnly(r))
    const byName = {}
    for (const r of list) {
      if (!byName[r.emp_name]) byName[r.emp_name] = { key: 'mg:' + b + ':' + r.emp_name, recs: [], account: r.account_number || '' }
      byName[r.emp_name].recs.push(r)
      if (!byName[r.emp_name].account && r.account_number) byName[r.emp_name].account = r.account_number
    }
    return Object.values(byName)
  }
  // 지점의 이체 유닛: 합산 지점이고 현재 보는 달이 합산 대상 월이면 여러 달 합산, 아니면 그 달만
  function unitsForBranch(b) {
    if (MERGE_BRANCHES[b] && MERGE_BRANCHES[b].includes(month)) {
      // 합산 결과(6+7월)는 기준월(6월)에만 표시, 다른 합산월(7월)에는 아무것도 표시하지 않음
      return month === mergeAnchorMonth(b) ? combinedUnitsForMergeBranch(b) : []
    }
    // _noTransfer: 급여대장·신고에는 넣되 이체(보드·이체용 엑셀·이체 합계)에서는 뺀다 (예: 익산 이태서 — 따로 지급)
    return buildUnits(records.filter(r => r.branch === b && !isRecordOnly(r) && !((r.work_data || {})._noTransfer)))
  }
  function unitAmt(u) { return u.recs.reduce((s, r) => s + transferAmt(r), 0) }
  function unitSeverance(u) { return u.recs.reduce((s, r) => s + recSeverance(r), 0) }          // 퇴직금 합계
  function unitWageNet(u) { return u.recs.reduce((s, r) => s + transferAmt(r) - recSeverance(r), 0) } // 퇴직금 뺀 월급 실수령
  // 유닛에 포함된 공제방식들(중복 제거). 직원=4대보험 / 알바=3.3% 로 표시.
  const DED_LABEL = { '4대': '4대보험', '3.3': '3.3%', 'none': '공제없음' }
  function unitDedTypes(u) {
    const types = [...new Set(u.recs.map(r => recDedType(r)))]
    // 한 사람을 직원분 + 별도분(예: 김현준 / 김현준p3)으로 나눠 합친 경우,
    // 4대보험(직원)·3.3%를 함께 띄우면 지급 담당자가 헷갈리므로 4대보험 하나로만 표시한다.
    if (types.includes('4대')) return ['4대']
    return types
  }
  function unitIsAlba(u) { return u.recs.every(r => r.emp_type !== '직원') }
  // 지점 화면 명단에서 뺀 사람 (급여대장·이체에는 그대로 들어간다)
  function unitAdminOnly(u) { return u.recs.every(r => !!((r.work_data || {})._adminOnly)) }
  // 사업소득(3.3%)으로만 이뤄진 유닛 — 신분이 직원이어도 3.3%로 뗀 달은 여기에 든다
  function unitIsBiz(u) { return u.recs.every(r => recDedType(r) !== '4대') }
  // ── 지급일: 근로소득(4대보험) 10일 / 사업소득(3.3%) 15일 ──
  //   신분(직원/알바)이 아니라 공제 방식으로 가른다. 그래야 지급일과 대장(급여대장/
  //   사업소득지급대장)이 늘 같은 쪽을 가리킨다. 단 구복만두는 전원 15일.
  function isPay15(u) {
    if (u.recs.some(r => PAY15_BRANCHES.includes(r.branch))) return true
    return unitIsBiz(u)
  }
  // 지급일 필터: 직원(매니저 포함)=10일 / 알바=15일
  function matchPayDay(u) {
    if (payDay === 'all') return true
    return payDay === 'alba' ? isPay15(u) : !isPay15(u)
  }
  const PAYDAY_LABEL = { all: '전체', staff: '10일 지급', alba: '15일 지급' }
  function unitMixed(u) { return u.recs.length > 1 }
  // ── 이체자가 "공제 전(세전) → 공제 → 실제 이체액" 을 한눈에 확인할 수 있도록 ──
  function unitGross(u) { return u.recs.reduce((s, r) => s + fixGrand(r) + recMeal(r), 0) } // 공제 전(세전+식대)
  function unitDeduction(u) { return u.recs.reduce((s, r) => s + recDeduction(r), 0) }                   // 공제 합계
  // 이 유닛의 공제 방식 이름 (4대보험 / 3.3% / 공제없음) — 배지와 동일 기준
  function unitDedLabel(u) {
    const t = unitDedTypes(u)
    if (t.includes('4대')) return '4대보험'
    if (t.includes('3.3')) return '3.3%'
    return '공제없음'
  }
  // 유닛 상태 = 가장 덜 진행된 레코드 기준 (모두 이체완료여야 '이체완료')
  function unitStatus(u) {
    let idx = STATUS_ORDER.length - 1
    for (const r of u.recs) idx = Math.min(idx, STATUS_ORDER.indexOf(txStatus(r)))
    return STATUS_ORDER[idx < 0 ? 0 : idx]
  }

  // 유닛 상태를 선택한 값으로 바로 변경 (드롭다운에서 선택)
  // 상태 변경 시 로컬 3곳(statusMap·records·mergeRecs)을 함께 갱신 → 초기화 effect 가
  // 옛 값으로 되돌리는 경합 방지. mergeRecs 까지 갱신해야 합산 지점도 유지된다.
  function applyStatusLocal(ids, next) {
    const idSet = new Set(ids)
    setStatusMap(m => { const n = { ...m }; for (const id of ids) n[id] = next; return n })
    setRecords(prev => prev.map(r => idSet.has(r.id) ? { ...r, transfer_status: next } : r))
    setMergeRecs(prev => {
      const o = {}
      for (const k of Object.keys(prev)) o[k] = prev[k].map(r => idSet.has(r.id) ? { ...r, transfer_status: next } : r)
      return o
    })
  }

  async function setUnitStatus(u, next) {
    const ids = u.recs.map(r => r.id)
    applyStatusLocal(ids, next)
    for (const r of u.recs) {
      const { error } = await supabase.from('payroll').update({ transfer_status: next }).eq('id', r.id)
      if (error) setTxUnavailable(true)
    }
  }

  // '한눈에 보기'에서 칸을 누르면 상태가 순환 (작성중→확정→이체완료→보류→…)
  function cycleUnitStatus(u) {
    const cur = unitStatus(u)
    const i = STATUS_ORDER.indexOf(cur)
    const next = STATUS_ORDER[(i + 1) % STATUS_ORDER.length]
    setUnitStatus(u, next)
  }
  // 계좌 문자열을 은행명 + 번호로 분리 (예: "기업은행 117-161493-01-011")
  function splitAcct(acct) {
    const s = (acct || '').trim()
    if (!s) return { bank: '', num: '' }
    const m = s.match(/^(\S+)\s+([\s\S]+)$/)
    return m ? { bank: m[1], num: m[2] } : { bank: '', num: s }
  }

  // 한 지점(현재 필터로 보이는 행 전체)을 한 번에 같은 상태로 변경
  async function setUnitsStatus(units, next) {
    const ids = []
    for (const u of units) for (const r of u.recs) ids.push(r.id)
    if (ids.length === 0) return
    applyStatusLocal(ids, next)
    const { error } = await supabase.from('payroll').update({ transfer_status: next }).in('id', ids)
    if (error) setTxUnavailable(true)
  }

  function unitNote(u) { return noteMap[u.recs[0]?.id] || '' }
  function setUnitNoteLocal(u, val) {
    setNoteMap(m => { const n = { ...m }; for (const r of u.recs) n[r.id] = val; return n })
  }
  // 비고는 포커스를 잃을 때(onBlur) 저장: ① 이 브라우저(localStorage) ② DB(컬럼 있으면)
  async function saveNote(u) {
    const val = unitNote(u)
    // ① localStorage 저장 — DB 컬럼이 없어도 이 컴퓨터에서는 항상 유지됨
    try {
      const stored = JSON.parse(localStorage.getItem(notesKey) || '{}')
      for (const r of u.recs) { if (val) stored[r.id] = val; else delete stored[r.id] }
      localStorage.setItem(notesKey, JSON.stringify(stored))
    } catch (e) {}
    // ② DB 저장 시도 — transfer_note 컬럼이 있으면 다른 기기와도 공유됨
    for (const r of u.recs) {
      const { error } = await supabase.from('payroll').update({ transfer_note: val }).eq('id', r.id)
      if (error) setNoteUnavailable(true)
    }
  }

  async function copyAcct(u) {
    try {
      await navigator.clipboard.writeText(u.account || '')
      setCopiedId(u.key)
      setTimeout(() => setCopiedId(c => (c === u.key ? null : c)), 1500)
    } catch (e) {
      // 클립보드 권한이 없으면 무시
    }
  }

  // ── 계좌번호 입력/수정 (이체 처리 화면에서 바로 → 급여 기록에 저장) ──
  //   유닛에 속한 모든 급여 기록의 account_number 를 같은 값으로 업데이트한다.
  //   저장하면 지점 급여 계산 화면의 '계좌번호' 칸에도 동일하게 반영된다.
  function startEditAcct(u) {
    setEditAcctKey(u.key)
    setAcctDraft(u.account || '')
  }
  function cancelEditAcct() {
    setEditAcctKey(null)
    setAcctDraft('')
  }
  async function saveAcct(u) {
    const value = acctDraft.trim()
    setAcctSaving(true)
    const ids = u.recs.map(r => r.id)
    let failed = false
    for (const id of ids) {
      const { error } = await supabase
        .from('payroll')
        .update({ account_number: value, updated_at: new Date().toISOString() })
        .eq('id', id)
      if (error) failed = true
    }
    setAcctSaving(false)
    if (failed) { alert('계좌 저장에 실패했습니다. 잠시 후 다시 시도해 주세요.'); return }
    // 화면 즉시 반영
    setRecords(prev => prev.map(r => ids.includes(r.id) ? { ...r, account_number: value } : r))
    setEditAcctKey(null)
    setAcctDraft('')
  }

  // ── 퇴직금 계산 ──
  // 선택 지점의 직원 목록 + 저장된 입·퇴사일 불러오기
  async function loadSevEmps(b) {
    setSevEmps([]); setSevEmp(''); setSevHire(''); setSevResign(''); setSevResult(null)
    if (!b) return
    const { data } = await supabase
      .from('payroll').select('emp_name, hire_date, resign_date, year, month')
      .eq('branch', b).order('year', { ascending: false }).order('month', { ascending: false })
    const map = {}
    for (const r of (data || [])) {
      if (!map[r.emp_name]) map[r.emp_name] = { name: r.emp_name, hire: r.hire_date || '', resign: r.resign_date || '' }
      else {
        if (!map[r.emp_name].hire && r.hire_date) map[r.emp_name].hire = r.hire_date
        if (!map[r.emp_name].resign && r.resign_date) map[r.emp_name].resign = r.resign_date
      }
    }
    setSevEmps(Object.values(map))
  }
  function pickSevEmp(name) {
    setSevEmp(name); setSevResult(null)
    const e = sevEmps.find(x => x.name === name)
    setSevHire(e?.hire || ''); setSevResign(e?.resign || '')
  }
  async function calcSeverance() {
    if (!sevBranch || !sevEmp || !sevHire) { alert('지점·직원·입사일을 확인해 주세요.'); return }
    setSevLoading(true); setSevResult(null)
    try {
      const { data } = await supabase
        .from('payroll').select('*').eq('branch', sevBranch).eq('emp_name', sevEmp)
        .order('year', { ascending: false }).order('month', { ascending: false })
      const recs = data || []
      if (recs.length === 0) { alert('해당 직원의 급여 데이터가 없어 계산할 수 없습니다.'); setSevLoading(false); return }
      // 퇴사일(없으면 오늘) 기준 직전 3개월(퇴사월 제외)
      const resignD = sevResign ? new Date(sevResign) : new Date()
      const rY = resignD.getFullYear(), rM = resignD.getMonth() + 1
      const wanted = []
      let y = rY, m = rM - 1
      for (let i = 0; i < 3; i++) { if (m < 1) { m = 12; y-- } wanted.push({ y, m }); m-- }
      let used = wanted.map(w => recs.find(r => r.year === w.y && r.month === w.m)).filter(Boolean)
      if (used.length < 3) {   // 직전 3개월 데이터가 부족하면 가장 최근 급여로 채움
        const extra = recs.filter(r => !used.includes(r)).slice(0, 3 - used.length)
        used = [...used, ...extra]
      }
      const wageSum = used.reduce((s, r) => s + fixGrand(r) + recMeal(r), 0)
      const daysSum = used.reduce((s, r) => s + new Date(r.year, r.month, 0).getDate(), 0)
      const avgDaily = daysSum > 0 ? wageSum / daysSum : 0
      const hireD = new Date(sevHire)
      const serviceDays = Math.max(0, Math.floor((resignD - hireD) / 86400000))
      const severance = avgDaily * 30 * (serviceDays / 365)
      setSevResult({ used, wageSum, daysSum, avgDaily, serviceDays, severance, eligible: serviceDays >= 365 })
    } catch (e) {
      alert('계산 오류: ' + e.message)
    } finally {
      setSevLoading(false)
    }
  }

  // 사업소득지급대장에 실제로 실리는 사람 수 — 대장 파일과 같은 기준
  //   같은 지점·같은 계좌의 4대보험 직원에게 합쳐지는 기록(예: 김현준P3)과 0원 기록은 대장에 안 나간다.
  function albaLedgerCount(rs) {
    const staffAcct = new Set(rs.filter(r => r.emp_type === '직원' && recDedType(r) === '4대' && (r.account_number || '').trim())
      .map(r => `${r.branch}|${r.account_number.trim()}`))
    return rs.filter(r => recDedType(r) !== '4대')
      .filter(r => { const a = (r.account_number || '').trim(); return !(a && staffAcct.has(`${r.branch}|${a}`)) })
      .filter(r => fixGrand(r) + recMeal(r) > 0).length
  }
  // 기록용(_recordOnly) 제외한 실제 집계 대상 레코드 (이체 화면과 동일 기준)
  const payRecords = records.filter(r => !isRecordOnly(r))
  // ── 전 지점 집계 ──
  const byBranch = branchesFor(branch).map(b => {
    const rs = records.filter(r => r.branch === b && !isRecordOnly(r))
    return {
      branch: b,
      count: rs.length,
      staff: rs.filter(r => r.emp_type === '직원').length,
      alba: rs.filter(r => r.emp_type !== '직원').length,
      // 대장이 갈리는 기준은 신분이 아니라 공제 방식이다 (3.3%로 뗀 직원은 사업소득대장으로)
      ledgerStaff: rs.filter(r => recDedType(r) === '4대').length,
      ledgerAlba: albaLedgerCount(rs),
      total: rs.reduce((s, r) => s + fixGrand(r), 0),
      staffTotal: rs.filter(r => r.emp_type === '직원').reduce((s, r) => s + fixGrand(r), 0),
      albaTotal: rs.filter(r => r.emp_type !== '직원').reduce((s, r) => s + fixGrand(r), 0),
      staffNet: rs.filter(r => r.emp_type === '직원').reduce((s, r) => s + transferAmt(r), 0),   // 이체와 동일(퇴직금 포함)
      albaNet: rs.filter(r => r.emp_type !== '직원').reduce((s, r) => s + transferAmt(r), 0),
      // 지점별 공제 (직원=4대보험, 알바=공제없음 / 원천세는 직원 소득세·지방세 + 알바 3.3%)
      major: rs.reduce((s, r) => s + recMajorIns(r), 0),                                          // 4대보험 (직원만)
      withhold: rs.reduce((s, r) => s + recWithholding(r), 0),                                    // 원천세
      staffWithhold: rs.filter(r => r.emp_type === '직원').reduce((s, r) => s + recWithholding(r), 0),
      albaWithhold: rs.filter(r => r.emp_type !== '직원').reduce((s, r) => s + recWithholding(r), 0),
      finalCount: rs.filter(r => r.status === 'final').length,
    }
  })
  // ── 사업자(법인)별 집계 ── 법인이 다르면 급여대장·원천세 신고가 따로 나간다
  const byCorpSummary = CORP_ORDER.map(cid => {
    const rs = records.filter(r => !isRecordOnly(r) && branchesFor(branch).includes(r.branch) && corpIdOfRecord(r) === cid)
    const bNames = [...new Set(rs.map(r => r.branch))]
    const bs = bNames.map(bn => {
      const rr = rs.filter(r => r.branch === bn)
      const sum = f => rr.reduce((t, r) => t + f(r), 0)
      return { branch: bn, count: rr.length,
        staff: rr.filter(r => r.emp_type === '직원').length,
        alba: rr.filter(r => r.emp_type !== '직원').length,
        ledgerStaff: rr.filter(r => recDedType(r) === '4대').length,
        ledgerAlba: albaLedgerCount(rr),
        total: sum(fixGrand), major: sum(recMajorIns), withhold: sum(recWithholding),
        company: sum(recMajorInsCompany),
        insAdj: sum(r => { const a = recAdj(r); return a.total - a.etc }),   // 공단 정산 (기타공제는 공단에 내는 돈이 아니라 제외)
        staffNet: rr.filter(r => r.emp_type === '직원').reduce((t, r) => t + transferAmt(r), 0),
        albaNet: rr.filter(r => r.emp_type !== '직원').reduce((t, r) => t + transferAmt(r), 0) }
    }).filter(x => x.count > 0)
    const sum = k => bs.reduce((t, x) => t + x[k], 0)
    return {
      cid, corp: CORPS[cid], branches: bs,
      count: sum('count'), staff: sum('staff'), alba: sum('alba'),
      total: sum('total'), major: sum('major'), withhold: sum('withhold'),
      ledgerStaff: sum('ledgerStaff'), ledgerAlba: sum('ledgerAlba'),
      net: sum('staffNet') + sum('albaNet'),
      company: sum('company'), insAdj: sum('insAdj'),
    }
  }).filter(x => x.branches.length > 0)

  // ── 사업자별 회사 납부액 ── 공단·세무서에 실제로 내는 돈 (4대보험 직원분+회사분 / 원천세)
  function renderCorpPayTable() {
    const rows = byCorpSummary.map(c => {
      const staff = c.major + c.insAdj
      return { key: c.cid, name: c.corp.payName, staff, company: c.company, ins: staff + c.company, withhold: c.withhold }
    })
    const total = k => rows.reduce((s, x) => s + x[k], 0)
    const cS = { padding: '8px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', borderBottom: '1px solid #ececec', whiteSpace: 'nowrap' }
    const hS = { ...cS, textAlign: 'center', color: '#8a8170', fontWeight: 700, background: '#f3efe6', borderBottom: '1px solid #d8d3c8' }
    const nS = { ...cS, textAlign: 'left', fontWeight: 700, color: '#1a1a1a' }
    const sumS = { ...cS, fontWeight: 800, background: '#f3efe6' }
    return (
      <div style={{ overflowX: 'auto', border: '1px solid #e2ded5', borderRadius: 12, background: '#fff', marginBottom: 16 }}>
        <div style={{ padding: '10px 12px 8px', fontSize: 13.5, fontWeight: 800, color: '#3f3a33' }}>사업자별 회사 납부액 <span style={{ fontWeight: 400, color: '#a89878', fontSize: 11.5 }}>{year}년 {month}월분</span></div>
        <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13, minWidth: 620 }}>
          <thead>
            <tr>
              <th style={{ ...hS, textAlign: 'left' }}>구분</th>
              <th style={hS}>직원분</th>
              <th style={hS}>회사분</th>
              <th style={{ ...hS, color: '#a8763a' }}>4대보험 납부</th>
              <th style={{ ...hS, color: '#a8763a' }}>원천세 납부</th>
              <th style={{ ...hS, background: '#ece7da' }}>납부 합계</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(x => (
              <tr key={x.key}>
                <td style={nS}>{x.name}</td>
                <td style={cS}>{x.staff ? fmt(x.staff) : '·'}</td>
                <td style={cS}>{x.company ? fmt(x.company) : '·'}</td>
                <td style={{ ...cS, fontWeight: 700 }}>{x.ins ? fmt(x.ins) : '·'}</td>
                <td style={{ ...cS, fontWeight: 700 }}>{x.withhold ? fmt(x.withhold) : '·'}</td>
                <td style={{ ...cS, fontWeight: 800, background: '#faf8f3' }}>{fmt(x.ins + x.withhold)}</td>
              </tr>
            ))}
            {rows.length > 1 && (
              <tr>
                <td style={{ ...nS, fontWeight: 800, background: '#f3efe6' }}>합계</td>
                <td style={sumS}>{fmt(total('staff'))}</td>
                <td style={sumS}>{fmt(total('company'))}</td>
                <td style={sumS}>{fmt(total('ins'))}</td>
                <td style={sumS}>{fmt(total('withhold'))}</td>
                <td style={{ ...sumS, background: '#ece7da' }}>{fmt(total('ins') + total('withhold'))}</td>
              </tr>
            )}
          </tbody>
        </table>
        <div style={{ fontSize: 11, color: '#a89878', padding: '8px 12px', lineHeight: 1.5 }}>
          사이트 계산값입니다. 4대보험은 공단 고지서와 다를 수 있어요 (회사분에 산재 1.0% 포함) · 원천세 = 소득세+지방세+알바 3.3%+소급
        </div>
      </div>
    )
  }

  // ── 지점별 합계 ── 법인과 상관없이 지점 전체 (광명·인계처럼 마흐트 사람이 섞인 지점도 지점 총액으로)
  function renderBranchTotalTable() {
    const rows = branchesFor(branch).map(b => {
      const rs = payRecords.filter(r => r.branch === b)
      const sum = f => rs.reduce((t, r) => t + f(r), 0)
      const staffIns = sum(recMajorIns) + sum(r => { const a = recAdj(r); return a.total - a.etc })
      const company = sum(recMajorInsCompany)
      const corps = CORP_ORDER.filter(cid => rs.some(r => corpIdOfRecord(r) === cid)).map(cid => CORPS[cid].short || '기타')
      return { branch: b, count: rs.length, gross: sum(fixGrand), net: sum(transferAmt),
        ins: staffIns + company, company, withhold: sum(recWithholding), corps }
    }).filter(x => x.count > 0)
    if (rows.length < 2) return null
    const total = k => rows.reduce((s, x) => s + x[k], 0)
    const cS = { padding: '8px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', borderBottom: '1px solid #ececec', whiteSpace: 'nowrap' }
    const hS = { ...cS, textAlign: 'center', color: '#8a8170', fontWeight: 700, background: '#f3efe6', borderBottom: '1px solid #d8d3c8' }
    const nS = { ...cS, textAlign: 'left', fontWeight: 700, color: '#1a1a1a' }
    const sumS = { ...cS, fontWeight: 800, background: '#f3efe6' }
    return (
      <div style={{ overflowX: 'auto', border: '1px solid #e2ded5', borderRadius: 12, background: '#fff', marginBottom: 16 }}>
        <div style={{ padding: '10px 12px 8px', fontSize: 13.5, fontWeight: 800, color: '#3f3a33' }}>지점별 합계 <span style={{ fontWeight: 400, color: '#a89878', fontSize: 11.5 }}>{year}년 {month}월분 · 법인 합침</span></div>
        <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13, minWidth: 620 }}>
          <thead>
            <tr>
              <th style={{ ...hS, textAlign: 'left' }}>지점</th>
              <th style={hS}>세전 인건비</th>
              <th style={{ ...hS, background: '#ece7da' }}>실지급(이체)</th>
              <th style={{ ...hS, color: '#a8763a' }}>4대보험 <span style={{ fontWeight: 400, fontSize: 11 }}>직원+회사</span></th>
              <th style={{ ...hS, color: '#a8763a' }}>원천세</th>
              <th style={hS}>총 인건비 <span style={{ fontWeight: 400, fontSize: 11 }}>세전+회사분</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map(x => (
              <tr key={x.branch} style={{ cursor: 'pointer' }} onClick={() => setBranch(x.branch)}>
                <td style={nS}>{x.branch} <span style={{ fontWeight: 400, color: '#aaa', fontSize: 11 }}>({x.count})</span>
                  {x.corps.length > 1 && <span style={{ marginLeft: 6, fontWeight: 600, fontSize: 10.5, color: '#4a6a8f', background: '#eef3f9',
                    border: '1px solid #c9d5e3', borderRadius: 999, padding: '1px 7px' }}>{x.corps.join('+')}</span>}
                </td>
                <td style={cS}>{fmt(x.gross)}</td>
                <td style={{ ...cS, fontWeight: 800, background: '#faf8f3' }}>{fmt(x.net)}</td>
                <td style={cS}>{x.ins ? fmt(x.ins) : '·'}</td>
                <td style={cS}>{x.withhold ? fmt(x.withhold) : '·'}</td>
                <td style={{ ...cS, fontWeight: 700 }}>{fmt(x.gross + x.company)}</td>
              </tr>
            ))}
            <tr>
              <td style={{ ...nS, fontWeight: 800, background: '#f3efe6' }}>합계</td>
              <td style={sumS}>{fmt(total('gross'))}</td>
              <td style={{ ...sumS, background: '#ece7da' }}>{fmt(total('net'))}</td>
              <td style={sumS}>{fmt(total('ins'))}</td>
              <td style={sumS}>{fmt(total('withhold'))}</td>
              <td style={sumS}>{fmt(total('gross') + total('company'))}</td>
            </tr>
          </tbody>
        </table>
      </div>
    )
  }

  const grandAll = byBranch.reduce((s, x) => s + x.total, 0)
  const staffAll = byBranch.reduce((s, x) => s + x.staffTotal, 0)
  const albaAll = byBranch.reduce((s, x) => s + x.albaTotal, 0)
  const staffNetAll = byBranch.reduce((s, x) => s + x.staffNet, 0)
  const albaNetAll = byBranch.reduce((s, x) => s + x.albaNet, 0)
  const netAll = staffNetAll + albaNetAll
  const majorAll = payRecords.reduce((s, r) => s + recMajorIns(r), 0)     // 4대보험 공제 합계
  const withholdAll = payRecords.reduce((s, r) => s + recWithholding(r), 0) // 원천세 공제 합계
  const majorCoAll = payRecords.reduce((s, r) => s + recMajorInsCompany(r), 0) // 4대보험 회사 부담분 합계
  const totalPeople = byBranch.reduce((s, x) => s + x.count, 0)
  const totalFinal = byBranch.reduce((s, x) => s + x.finalCount, 0)

  // ── 지점별 현황: 보기 전환 (월급 / 4대보험 / 원천세) ──
  const METRICS = {
    wage:     { label: '월급(세전)', amount: x => x.total,    staff: x => x.staffTotal,   alba: x => x.albaTotal,     all: grandAll },
    major:    { label: '4대보험',    amount: x => x.major,    staff: x => x.major,        alba: x => 0,               all: majorAll, note: '직원만 부과' },
    withhold: { label: '원천세',     amount: x => x.withhold, staff: x => x.staffWithhold, alba: x => x.albaWithhold, all: withholdAll, note: '직원 소득세+지방세 / 알바 3.3%' },
  }
  const metric = METRICS[branchMetric] || METRICS.wage

  // 현재(단일 지점) 집계
  const totalGrand = payRecords.reduce((s, r) => s + fixGrand(r), 0)
  const curStaff = payRecords.filter(r => r.emp_type === '직원').length
  const curAlba = payRecords.filter(r => r.emp_type !== '직원').length
  const curStaffTotal = payRecords.filter(r => r.emp_type === '직원').reduce((s, r) => s + fixGrand(r), 0)
  const curAlbaTotal = payRecords.filter(r => r.emp_type !== '직원').reduce((s, r) => s + fixGrand(r), 0)
  const curStaffNet = payRecords.filter(r => r.emp_type === '직원').reduce((s, r) => s + transferAmt(r), 0)   // 이체와 동일(퇴직금 포함)
  const curAlbaNet = payRecords.filter(r => r.emp_type !== '직원').reduce((s, r) => s + transferAmt(r), 0)
  const curMajor = payRecords.reduce((s, r) => s + recMajorIns(r), 0)
  const curWithhold = payRecords.reduce((s, r) => s + recWithholding(r), 0)
  const curFinal = payRecords.filter(r => r.status === 'final').length

  // ── 전 지점 요약 엑셀(CSV) 내보내기 — 보고용 ──
  function downloadSummary() {
    const BOM = '﻿'
    const head = ['지점', '총인원', '직원수', '알바수', '세전인건비', '4대보험', '원천세', '직원지급액', '직원실지급', '알바지급액', '알바실지급', '실지급합계', '마감완료', '전체대비']
    const lines = byBranch.map(x =>
      [x.branch, x.count, x.staff, x.alba, x.total, x.major, x.withhold, x.staffTotal, x.staffNet, x.albaTotal, x.albaNet, x.staffNet + x.albaNet, `${x.finalCount}/${x.count}`,
       x.count > 0 ? `${Math.round(x.finalCount / x.count * 100)}%` : '-']
        .map(v => `"${v}"`).join(','))
    const totalLine = ['전체 합계', totalPeople,
      byBranch.reduce((s, x) => s + x.staff, 0), byBranch.reduce((s, x) => s + x.alba, 0),
      grandAll, majorAll, withholdAll, staffAll, staffNetAll, albaAll, albaNetAll, netAll, `${totalFinal}/${totalPeople}`,
      totalPeople > 0 ? `${Math.round(totalFinal / totalPeople * 100)}%` : '-']
      .map(v => `"${v}"`).join(',')
    const csv = BOM + [
      `"${year}년 ${month}월 전 지점 인건비 요약"`, '',
      `"세전 인건비(월급)","${grandAll}","4대보험 공제","${majorAll}","원천세 공제","${withholdAll}","실지급 합계","${netAll}"`, '',
      head.map(v => `"${v}"`).join(','),
      ...lines, totalLine,
    ].join('\n')
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `전지점_인건비요약_${year}년${month}월.csv`
    a.click()
    URL.revokeObjectURL(url)
  }

  // ── 세무사 제출용: 급여대장(직원) / 사업소득지급대장(알바) — 버튼마다 파일 하나씩 ──
  //   · 공제·차인지급액은 넣지 않는다 (세무사가 직접 계산) → 지급 항목까지만
  //   · 알바 기록이 같은 지점·같은 계좌의 직원과 묶이면(예: 김현준P3) 그 직원 '연장근로수당'에 합산하고
  //     사업소득지급대장에서는 뺀다. 앱에서 이미 '추가 지급'으로 합쳐둔 달(_retroPay)도 같은 자리에 넣는다.
  //   kind: 'staff' = 급여대장(직원)만 / 'alba' = 사업소득지급대장(알바)만 — 파일을 따로 받는다
  //   · 법인(사업자)이 다르면 대장을 섞을 수 없다 → 법인별로 파일을 따로 만든다.
  //     (더콤마 6개 지점 = 데이원 / 남양주점 = 우드앤)
  //   onlyCorp 를 주면 그 법인만 (버튼이 법인마다 따로 있어 한 번에 한 파일씩 받는다)
  //   withDeduct=true 면 공제(4대보험·소득세)와 차인지급액까지 넣는다
  function downloadTaxLedgerXlsx(kind = 'staff', onlyCorp = null, withDeduct = false) {
    const all = records.filter(r => !isRecordOnly(r) && branchesFor(branch).includes(r.branch))
    if (all.length === 0) { alert('이 달에 내려받을 급여 자료가 없습니다.'); return }
    // 법인별로 묶는다 (지점이 목록에 없으면 '기타'로)
    const byCorp = new Map()
    for (const r of all) {
      const cid = corpIdOfRecord(r)
      if (onlyCorp && cid !== onlyCorp) continue
      if (!byCorp.has(cid)) byCorp.set(cid, [])
      byCorp.get(cid).push(r)
    }
    let made = 0
    for (const [cid, rowsOfCorp] of byCorp) {
      if (taxLedgerWrite(kind, rowsOfCorp, cid, withDeduct)) made++
    }
    if (made === 0) {
      const who = onlyCorp ? `${(CORPS[onlyCorp] || CORPS.etc).short || '이 사업자'} ` : ''
      alert(kind === 'alba' ? `이 달에 ${who}사업소득(알바) 지급 대상이 없습니다.`
                            : `이 달에 ${who}급여대장(직원) 대상이 없습니다.`)
    }
  }

  // ── 대장 글자 잘림 방지 ── 칸 너비·줄 높이를 내용에 맞춰 '넓히기만' 한다 (원본 서식보다 좁아지지는 않는다)
  //   · 흰 칸(사람 자료): 이름·지점·날짜·금액이 한 줄에 다 보이도록 칸을 넓힌다 (최대 16)
  //   · 회색 칸(머리글): 칸은 그대로 두고, 두 줄로 접히면 줄 높이를 키운다
  //   · 넓힌 뒤에도 접히는 글자는 그 줄 높이를 키운다
  //   글자 폭: 반각 1자 = 글자크기(pt)의 절반, 한글·전각 = 글자크기. 엑셀 칸 너비 1 ≈ 7px.
  function fitLedgerSheet(ws) {
    if (!ws || !ws['!ref']) return
    const rg = XLSX.utils.decode_range(ws['!ref'])
    const cols = ws['!cols'] || (ws['!cols'] = [])
    const rows = ws['!rows'] || (ws['!rows'] = [])
    const merges = ws['!merges'] || []
    const mergeAt = (r, c) => merges.find(m => r >= m.s.r && r <= m.e.r && c >= m.s.c && c <= m.e.c)
    const chW = (ch) => (/[ᄀ-ᇿ⺀-꓏가-힣豈-﫿＀-￯]/.test(ch) ? 2 : 1)
    const unitsOf = (s, sz) => { let u = 0; for (const ch of String(s)) u += chW(ch); return u * (sz / 2) * (4 / 3) / 7 }
    const textOf = (cell) => (cell.t === 'n' ? Math.round(Number(cell.v) || 0).toLocaleString('en-US') : String(cell.v == null ? '' : cell.v))
    const PAD = 1.3, MAXW = 16
    const each = (fn) => {
      for (let r = rg.s.r; r <= rg.e.r; r++) for (let c = rg.s.c; c <= rg.e.c; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })]
        if (!cell || cell.v === '' || cell.v == null) continue
        if (!(cell.s && cell.s.alignment && cell.s.alignment.wrapText)) continue   // 제목·회사명처럼 옆 칸으로 흘러가는 글자는 건드리지 않는다
        const m = mergeAt(r, c)
        if (m && (m.s.r !== r || m.s.c !== c)) continue
        fn(r, c, cell, m)
      }
    }
    const szOf = (cell) => Number(cell.s.font && cell.s.font.sz) || 9
    const isHead = (cell) => !!(cell.s.fill && cell.s.fill.fgColor && cell.s.fill.fgColor.rgb === 'C0C0C0')
    // 1) 칸 너비: 흰 칸은 글 전체, 회색 칸은 끊을 수 없는 덩어리(숫자·영문)만큼
    each((r, c, cell, m) => {
      if (m && m.e.c > m.s.c) return
      const txt = textOf(cell), sz = szOf(cell)
      let need
      if (isHead(cell)) need = Math.max(0, ...txt.split(/[^0-9A-Za-z,.\-/:]+/).map(t => unitsOf(t, sz)))
      else need = unitsOf(txt, sz)
      need = Math.min(MAXW, need + PAD)
      const cur = (cols[c] && cols[c].wch) || 8.43
      if (need > cur) cols[c] = { ...(cols[c] || {}), wch: Math.round(need * 100) / 100 }
    })
    // 2) 줄 높이: 접히는 줄 수 × 글자 높이
    each((r, c, cell, m) => {
      const c2 = m ? m.e.c : c, r2 = m ? m.e.r : r
      let w = 0; for (let k = c; k <= c2; k++) w += (cols[k] && cols[k].wch) || 8.43
      const sz = szOf(cell)
      const lines = Math.max(1, Math.ceil(unitsOf(textOf(cell), sz) / Math.max(1, w - PAD + 0.6)))
      const need = lines * sz * 1.28 + 3
      let have = 0; for (let k = r; k <= r2; k++) have += (rows[k] && rows[k].hpt) || 15
      if (need > have) {
        const add = (need - have) / (r2 - r + 1)
        for (let k = r; k <= r2; k++) rows[k] = { ...(rows[k] || {}), hpt: Math.round((((rows[k] && rows[k].hpt) || 15) + add) * 100) / 100 }
      }
    })
  }

  // 한 법인분 대장을 만들어 저장한다. 대상자가 없으면 false.
  function taxLedgerWrite(kind, rows, corpId, withDeduct = false) {
    const rrn = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length === 13 ? `${d.slice(0, 6)}-${d.slice(6)}` : String(v || '').trim() }
    const corp = CORPS[corpId] || CORPS.etc
    const corpName = corp.name || (branch === ALL ? '전 지점' : branch)
    const corpTag = corp.label ? `_${corp.label}` : ''

    // 같은 지점·같은 계좌에 직원이 있으면 그 알바 기록은 직원 쪽으로 합친다
    const staffByAcct = {}
    for (const r of rows) {
      // 급여대장에 실제로 실릴 사람만 '합칠 대상'이 된다.
      //   3.3%로 뗀 달의 직원은 사업소득지급대장으로 가므로 여기 넣으면 자기 자신에게 합쳐져
      //   양쪽 대장에서 모두 사라진다.
      if (r.emp_type !== '직원' || recDedType(r) !== '4대') continue
      const a = (r.account_number || '').trim()
      if (a) staffByAcct[`${r.branch}|${a}`] = r
    }
    const mergedInto = new Map()    // 직원 record.id → 합산된 알바 지급액
    const mergedName = new Map()
    const albaRows = []
    for (const r of rows) {
      // 3.3%로 원천징수한 달은 신분이 직원이어도 사업소득이라 사업소득지급대장으로 간다
      if (r.emp_type === '직원' && recDedType(r) === '4대') continue
      const a = (r.account_number || '').trim()
      const host = a ? staffByAcct[`${r.branch}|${a}`] : null
      if (host) {
        const amt = fixGrand(r) + recMeal(r)
        if (amt > 0) {
          mergedInto.set(host.id, (mergedInto.get(host.id) || 0) + amt)
          mergedName.set(host.id, [...(mergedName.get(host.id) || []), r.emp_name])
        }
      } else if (fixGrand(r) + recMeal(r) > 0) albaRows.push(r)
    }
    const staffRows = rows.filter(r => r.emp_type === '직원' && recDedType(r) === '4대')
      .sort((a, b) => a.branch.localeCompare(b.branch, 'ko') || a.emp_name.localeCompare(b.emp_name, 'ko'))
    albaRows.sort((a, b) => a.branch.localeCompare(b.branch, 'ko') || a.emp_name.localeCompare(b.emp_name, 'ko'))


    // ───── 세무사 원본 양식 공통 ─────
    //   두 대장 모두 세무사 프로그램 출력물(.xls)을 셀 단위로 뜯어 그대로 옮겼다.
    //   글씨체·크기·굵기·정렬·테두리(얇은선/굵은선)·회색 머리글·칸 너비·줄 높이·여백·쪽 나눔까지 원본 값이다.
    //   (BIFF 의 FONT·XF 레코드와 셀별 XF 번호를 직접 읽어 확인)
    const LN = { t: { style: 'thin', color: { rgb: '000000' } }, m: { style: 'medium', color: { rgb: '000000' } } }
    const bd = (l, r, t, b) => {                  // 't'=얇은선 'm'=굵은선 null=없음
      const o = {}
      if (l) o.left = LN[l]; if (r) o.right = LN[r]; if (t) o.top = LN[t]; if (b) o.bottom = LN[b]
      return o
    }
    const GRAY = { patternType: 'solid', fgColor: { rgb: 'C0C0C0' } }
    const WHITE = { patternType: 'solid', fgColor: { rgb: 'FFFFFF' } }
    const F = (name, sz, bold) => ({ name, sz, ...(bold ? { bold: true } : {}) })
    const BT = '바탕체', DU = '돋움체'
    const AL = (h) => ({ horizontal: h, vertical: 'center', wrapText: true })
    const mm = String(month).padStart(2, '0')
    const V = (v) => (withDeduct ? v : '')        // 체크 안 하면 칸만 두고 숫자는 비운다

    // ───── 시트 1: 급여대장 (직원) ─────
    //   16칸(A~P). 한 사람이 3줄:
    //     1줄  사원번호 · 성명 · 지급항목 · 공제항목
    //     2줄  입사일  · (직급) · 정산항목 · 공제합계
    //     3줄  퇴사일  · 부서   · 지급합계 · 차인지급액
    //   11명마다 머리글을 다시 찍는다. 정렬은 입사일순(=원본의 '코드순').
    //   '부 서' 칸에는 지점을 넣는다(원본은 비어 있는 칸).
    const P = {}, pMerges = []
    {
      const PAGE_N = 11, NCOL = 16, C_CUT = 8, C_D0 = 9, C_DT = 14, C_RCP = 15
      // 굵은 세로선: 인적사항 | 기본급여 | 공제 | 영수인 경계
      const Lm = c => [0, 2, 9, 15].includes(c), Rm = c => [1, 8, 14, 15].includes(c)
      const put = (r, c, v, font, h, border, fill, numFmt) => {
        const num = typeof v === 'number' && v !== 0
        const cell = { v: num ? v : (v == null || v === 0 ? '' : v), t: num ? 'n' : 's',
          s: { font, alignment: AL(h), border, fill: fill || WHITE } }
        if (numFmt) cell.s.numFmt = numFmt
        P[XLSX.utils.encode_cell({ r, c })] = cell
      }
      const rows = []; const setH = (r, h) => { rows[r] = { hpt: h } }
      const HD1 = ['사원번호', '성  명', '기본급', '식대', '연장근로수당', '야간근로수당', '기타', '휴일근로수당', '근태공제', '국민연금', '건강보험', '고용보험', '장기요양보험료', '소득세', '지방소득세']
      // 2026년 12월분부터 휴일야간수당을 휴일근로수당 아래(2번째 줄)에 따로 적는다 (사장님 요청 12/16).
      //   그 전 달은 세무사 원본처럼 휴일근로수당 칸에 합쳐 적는다.
      const splitHolNight = Number(year) * 12 + Number(month) >= 2026 * 12 + 12
      const HD2 = ['입 사 일', '주민등록번호', '', '', '', '', '', splitHolNight ? '휴일야간수당' : '', '', '국민연금정산', '건강보험정산', '장기요양보험정산', '고용보험정산', '기타공제', '공제합계']
      const HD3 = ['퇴 사 일', '부  서', '', '', '', '', '', '', '지급합계', '', '', '', '', '', '차인지급액']
      const lastDay = new Date(year, month, 0).getDate()
      const pageHead = (r0, pageNo, pageTot) => {
        setH(r0, 23.95); setH(r0 + 1, 15.9); setH(r0 + 2, 14.95); setH(r0 + 3, 2.1)
        for (let k = 4; k <= 7; k++) setH(r0 + k, 12.75)
        const plain = (r, c, v, font, h) => { P[XLSX.utils.encode_cell({ r, c })] = { v, t: 's', s: { font, alignment: { horizontal: h, vertical: 'center' }, fill: WHITE } } }
        plain(r0, 7, `${year}년 ${mm}월분  급여대장`, F(BT, 18, true), 'center')
        plain(r0 + 2, 0, corpName, F(BT, 9), 'left')
        // 회사명이 길면 옆 칸 글자에 가려 잘린다 → 긴 이름일 때는 '정렬' 표기를 빼고 이름을 끝까지 보여준다
        if (String(corpName).length <= 12) plain(r0 + 2, 3, '정렬 :코드순', F(BT, 9), 'left')
        plain(r0 + 2, 7, `[귀속:${year}년 ${mm}월] [지급:${year}년 ${mm}월 ${lastDay}일]`, F(BT, 9), 'center')
        plain(r0 + 2, 14, 'page :', F(DU, 8), 'left')
        P[XLSX.utils.encode_cell({ r: r0 + 2, c: 15 })] = { v: `${pageNo} / ${pageTot}`, t: 's', s: { font: F(DU, 8), alignment: { horizontal: 'center', vertical: 'center' } } }
        // 묶음 머리글 (돋움체 9 굵게, 위 굵은선·아래 얇은선)
        ;[[0, 1, '인 적 사 항'], [2, 8, '기  본  급  여  및  제  수  당'], [9, 14, '공  제   및   차  인  지  급  액 ']]
          .forEach(([c1, c2, label]) => {
            pMerges.push({ s: { r: r0 + 4, c: c1 }, e: { r: r0 + 4, c: c2 } })
            for (let c = c1; c <= c2; c++) put(r0 + 4, c, c === c1 ? label : '', F(DU, 9, true), 'center', bd('m', 'm', 'm', 't'), GRAY)
          })
        for (let k = 4; k <= 7; k++) put(r0 + k, C_RCP, k === 4 ? '영수인' : '', F(DU, 9, true), 'center', bd('m', 'm', 'm', 'm'), GRAY)
        pMerges.push({ s: { r: r0 + 4, c: C_RCP }, e: { r: r0 + 7, c: C_RCP } })
        // 머리글 3줄 — 인적사항 칸·공제합계·차인지급액·지급합계는 돋움체, 나머지는 바탕체
        ;[HD1, HD2, HD3].forEach((H, k) => H.forEach((t, c) => {
          const du = c <= 1 || (k === 1 && c === C_DT) || (k === 2 && (c === C_DT || c === C_CUT))
          put(r0 + 5 + k, c, t, F(du ? DU : BT, 9), 'center',
            bd(Lm(c) ? 'm' : 't', Rm(c) ? 'm' : 't', 't', k === 2 ? 'm' : 't'), GRAY)
        }))
      }
      // 사람 한 블록(3줄) — 굵은선 위치까지 원본 그대로
      //   · 블록 위·아래 굵은선, 그룹 경계 세로 굵은선
      //   · 지급합계·공제합계·차인지급액 칸은 굵은선 상자
      //   · 영수인 칸은 3줄을 하나의 굵은선 상자로 (병합은 하지 않음)
      const blockBorder = (k, c) => {
        if (c === C_RCP) return bd('m', 'm', k === 0 ? 'm' : null, k === 2 ? 'm' : null)
        let l = Lm(c) ? 'm' : 't', r = Rm(c) ? 'm' : 't', t = k === 0 ? 'm' : 't', b = k === 2 ? 'm' : 't'
        const boxes = [[2, C_CUT], [1, C_DT], [2, C_DT]]          // (줄, 칸)
        for (const [bk, bc] of boxes) {
          if (k === bk && c === bc) { l = r = t = b = 'm' }
          if (k === bk - 1 && c === bc) b = 'm'                    // 상자 바로 위 칸의 아랫선
          if (k === bk && c === bc - 1) r = 'm'                    // 상자 바로 왼쪽 칸의 오른선
        }
        return bd(l, r, t, b)
      }
      const block = (a, cells) => {          // cells[k][c] = 값
        for (let k = 0; k < 3; k++) {
          setH(a + k, 12.75)
          for (let c = 0; c < NCOL; c++) {
            const v = (cells[k] || {})[c]
            if (c === C_RCP) { put(a + k, c, '', F(DU, 8), 'center', blockBorder(k, c)); continue }
            const num = c >= 2
            put(a + k, c, v === undefined ? '' : v, F(BT, 8), num ? 'right' : 'center', blockBorder(k, c), null, num ? '##,###' : undefined)
          }
        }
      }

      // '코드순' — 세무사 사원코드(work_data._empCode)가 있으면 코드 숫자 순, 없으면 입사일순
      const codeOf = r => String(((r.work_data || {})._empCode) || '').trim()
      const ordered = [...staffRows].sort((a, b) => {
        const ca = codeOf(a), cb = codeOf(b)
        if (ca && cb) return Number(ca) - Number(cb) || ca.localeCompare(cb)
        if (ca || cb) return ca ? -1 : 1
        return String(a.hire_date || '9999').localeCompare(String(b.hire_date || '9999')) ||
          a.emp_name.localeCompare(b.emp_name, 'ko')
      })
      const pageTot = Math.max(1, Math.ceil(ordered.length / PAGE_N))
      const T = { basic: 0, meal: 0, ot: 0, night: 0, etc: 0, hol: 0, holN: 0, cut: 0, pay: 0,
                  pension: 0, health: 0, employment: 0, care: 0, incomeTax: 0, localTax: 0, ded: 0, net: 0,
                  aP: 0, aH: 0, aC: 0, aE: 0, aX: 0 }
      let pr = 0
      ordered.forEach((r, i) => {
        if (i % PAGE_N === 0) {
          if (i > 0) pr += 2                                         // 쪽 사이 빈 두 줄
          pageHead(pr, Math.floor(i / PAGE_N) + 1, pageTot)
          pr += 8
        }
        const cut = recAttendanceCut(r)
        // 같은 계좌로 묶인 알바분·_retroAs='ot' 추가지급 → 연장근로수당 / 그 밖의 추가지급 → 기타
        const retroAsOt = (r.work_data || {})._retroAs === 'ot'
        const merged = (mergedInto.get(r.id) || 0) + (retroAsOt ? recRetroPay(r) : 0)
        const etc = retroAsOt ? 0 : recRetroPay(r)
        const basic = (Number(r.basic_pay) || 0) + cut + (Number(r.weekly_holiday_pay) || 0)   // 주휴수당 칸이 없어 기본급에 포함
        const meal = recMeal(r)
        const ot = (Number(r.overtime_pay) || 0) + merged
        const night = Number(r.night_pay) || 0
        const holN = Number(r.holiday_night_pay) || 0
        const hol = (Number(r.holiday_pay) || 0) + (Number(r.holiday_overtime_pay) || 0) + (splitHolNight ? 0 : holN)
        const pay = basic + meal + ot + night + etc + hol + (splitHolNight ? holN : 0) - cut
        const dt = recDedDetail(r)
        const net = pay - dt.total
        block(pr, [
          { 0: codeOf(r) || String(i + 1).padStart(3, '0'), 1: r.emp_name, 2: basic, 3: meal, 4: ot, 5: night, 6: etc, 7: hol, 8: cut ? -cut : 0,
            9: V(dt.pension), 10: V(dt.health), 11: V(dt.employment), 12: V(dt.care), 13: V(dt.incomeTax + dt.retro), 14: V(dt.localTax) },
          { 0: r.hire_date || '', 1: rrn(r.resident_id), 7: splitHolNight ? holN : undefined, 9: V(dt.adj.pension), 10: V(dt.adj.health), 11: V(dt.adj.care), 12: V(dt.adj.employment), 13: V(dt.adj.etc), 14: V(dt.total) },
          { 0: r.resign_date || '', 1: r.branch, 8: pay, 14: V(net) },
        ])
        T.basic += basic; T.meal += meal; T.ot += ot; T.night += night; T.etc += etc; T.hol += hol; T.holN += splitHolNight ? holN : 0; T.cut += cut; T.pay += pay
        T.pension += dt.pension; T.health += dt.health; T.employment += dt.employment; T.care += dt.care
        T.incomeTax += dt.incomeTax + dt.retro; T.localTax += dt.localTax; T.ded += dt.total; T.net += net
        T.aP += dt.adj.pension; T.aH += dt.adj.health; T.aC += dt.adj.care; T.aE += dt.adj.employment; T.aX += dt.adj.etc
        pr += 3
      })
      // 합계 — 사람 블록과 같은 모양, 왼쪽 두 칸만 병합·회색
      block(pr, [
        { 2: T.basic, 3: T.meal, 4: T.ot, 5: T.night, 6: T.etc, 7: T.hol, 8: T.cut ? -T.cut : 0,
          9: V(T.pension), 10: V(T.health), 11: V(T.employment), 12: V(T.care), 13: V(T.incomeTax), 14: V(T.localTax) },
        { 7: splitHolNight ? T.holN : undefined, 9: V(T.aP), 10: V(T.aH), 11: V(T.aC), 12: V(T.aE), 13: V(T.aX), 14: V(T.ded) },
        { 8: T.pay, 14: V(T.net) },
      ])
      for (let k = 0; k < 3; k++) for (let c = 0; c < 2; c++)
        put(pr + k, c, k === 0 && c === 0 ? `합계 (${ordered.length}명)` : '', F(BT, 8), 'center', bd('m', 'm', 'm', 'm'), GRAY)
      pMerges.push({ s: { r: pr, c: 0 }, e: { r: pr + 2, c: 1 } })
      pr += 3
      P['!cols'] = [{ wch: 6.17 }, { wch: 6.17 }, ...Array.from({ length: 13 }, () => ({ wch: 8.17 })), { wch: 3.17 }]
      P['!rows'] = rows
      P['!margins'] = { left: 0, right: 0, top: 0.1979166716337204, bottom: 0, header: 0.5, footer: 0.5 }
      P['!merges'] = pMerges
      P['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: pr - 1, c: NCOL - 1 } })
    }

    // ───── 시트 2: 사업소득지급대장 (알바) ─────
    //   10칸(A~J). 한 사람이 2줄:
    //     1줄  NO · 코드 · 성명 · 귀속년월 · 지급액 · 소득세   · 예술/특고인경비 · 학자금상환액 · (빈칸)    · 영수인
    //     2줄                    지급년월          지방소득세 · 고용보험료      · 산재보험료   · 차인지급액
    //   17명마다 머리글을 다시 찍는다. 정렬은 지점(가나다)·이름순 — 원본과 같다.
    //   소득세 = 지급액×3% 10원 미만 절사, 지방소득세 = 소득세×10% 10원 미만 절사 (원본 46명 전원 이 규칙)
    const B = {}
    {
      const PAGE_N = 17, NCOL = 10
      const bMerges = []
      const put = (r, c, v, font, h, border, fill, numFmt) => {
        const num = typeof v === 'number' && v !== 0
        const cell = { v: num ? v : (v == null || v === 0 ? '' : v), t: num ? 'n' : 's',
          s: { font, alignment: AL(h), border, fill: fill || WHITE } }
        if (numFmt) cell.s.numFmt = numFmt
        B[XLSX.utils.encode_cell({ r, c })] = cell
      }
      const rows = []; const setH = (r, h) => { rows[r] = { hpt: h } }
      const side = (c) => [c === 0 ? 'm' : 't', c === NCOL - 1 ? 'm' : 't']   // 바깥 세로선만 굵게
      const VMERGE = [0, 1, 4, 9]                                            // 두 줄을 합치는 칸 (성명 칸은 2줄에 주민번호)
      const BH1 = ['NO', '코드', '성   명', '귀속년월', '지급액', '소득세', '예술/특고인 경비', '학자금상환액', '', '영수인']
      const BH2 = ['', '', '주민등록번호', '지급년월', '', '지방소득세', '고용보험료', '산재보험료', '차인지급액', '']
      // 주민번호: 숫자 13자리면 앞6-뒤7 로 맞춰 찍는다 (사이트에 하이픈 없이 적힌 사람도 있음)
      const ymTxt = `${year}.${mm}`
      const pageHead = (r0) => {
        setH(r0, 27.75); setH(r0 + 1, 8.55); setH(r0 + 2, 10.15); setH(r0 + 3, 1.2); setH(r0 + 4, 18.75); setH(r0 + 5, 18.75)
        B[XLSX.utils.encode_cell({ r: r0, c: 5 })] = { v: `(${year}년${mm}월) 사업소득지급대장(합계)`, t: 's',
          s: { font: F(BT, 15, true), alignment: { horizontal: 'center', vertical: 'center' }, fill: WHITE } }
        B[XLSX.utils.encode_cell({ r: r0 + 2, c: 0 })] = { v: `회사명:${corpName}`, t: 's',
          s: { font: F(BT, 8), alignment: { horizontal: 'left', vertical: 'center' }, fill: WHITE } }
        for (let c = 0; c < NCOL; c++) {
          const [l, r] = side(c)
          put(r0 + 4, c, BH1[c], F(DU, 9), 'center', bd(l, r, 'm', 't'), GRAY)
          put(r0 + 5, c, BH2[c], F(DU, 9), 'center', bd(l, r, VMERGE.includes(c) ? 'm' : 't', 't'), GRAY)
        }
        VMERGE.forEach(c => bMerges.push({ s: { r: r0 + 4, c }, e: { r: r0 + 5, c } }))
      }
      const T = { amt: 0, tax: 0, local: 0, net: 0 }
      let br = 0
      albaRows.forEach((r, i) => {
        if (i % PAGE_N === 0) {
          if (i > 0) br += 2
          pageHead(br); br += 6
        }
        const amt = fixGrand(r) + recMeal(r)
        const dt = recDedDetail(r)
        const tax = dt.bizTax + dt.retro, local = dt.bizLocal, net = amt - dt.total
        T.amt += amt; T.tax += tax; T.local += local; T.net += net
        setH(br, 18.7); setH(br + 1, 20.65)
        for (let k = 0; k < 2; k++) for (let c = 0; c < NCOL; c++) {
          const [l, rr] = side(c); const b = bd(l, rr, 't', 't')
          let v = '', font = F(BT, 9), h = c <= 3 ? 'center' : 'right', fmt = c >= 4 && c <= 8 ? '###,###,###' : undefined
          if (k === 0) {
            if (c === 0) v = String(i + 1)
            else if (c === 1) v = String(((r.work_data || {})._empCode) || '').trim() || String(i + 1).padStart(6, '0')   // 세무사 사원코드
            else if (c === 2) v = r.emp_name
            else if (c === 3) v = ymTxt
            else if (c === 4) v = amt
            else if (c === 5) v = V(tax)
            else if (c === 8) font = F(DU, 9)
          } else {
            if (c === 2) { v = rrn(r.resident_id); font = F(BT, 8) }
            else if (c === 3) v = ymTxt
            else if (c === 5) v = V(local)
            else if (c === 8) v = V(net)
          }
          if (c === 9) { font = F(DU, 8); h = 'center' }
          put(br + k, c, v, font, h, b, null, fmt)
        }
        VMERGE.forEach(c => bMerges.push({ s: { r: br, c }, e: { r: br + 1, c } }))
        br += 2
      })
      // 총   계 (2줄) — 왼쪽 네 칸 병합·회색, 바닥 굵은선
      setH(br, 18.75); setH(br + 1, 18.3)
      for (let k = 0; k < 2; k++) for (let c = 0; c < NCOL; c++) {
        const [l, rr] = side(c)
        const bottom = (k === 1 || [0, 1, 2, 3, 4, 9].includes(c)) ? 'm' : 't'
        let v = '', font = F(BT, 9), h = 'right', fill = null
        if (c <= 3) { font = F(DU, 9); h = 'center'; fill = GRAY; if (k === 0 && c === 0) v = '총   계' }
        else if (c === 4 && k === 0) v = T.amt
        else if (c === 5) v = V(k === 0 ? T.tax : T.local)
        else if (c === 8) { if (k === 0) font = F(DU, 9); else v = V(T.net) }
        else if (c === 9) { font = F(DU, 9); h = 'center' }
        put(br + k, c, v, font, h, bd(c <= 3 ? 'm' : l, rr, 't', bottom), fill, c >= 4 && c <= 8 ? '###,###,###' : undefined)
      }
      bMerges.push({ s: { r: br, c: 0 }, e: { r: br + 1, c: 3 } })
      bMerges.push({ s: { r: br, c: 4 }, e: { r: br + 1, c: 4 } })
      bMerges.push({ s: { r: br, c: 9 }, e: { r: br + 1, c: 9 } })
      br += 2
      B['!cols'] = [2.17, 4.17, 13.17, 8.17, 10.17, 11.17, 10.17, 8.17, 8.17, 6.17].map(w => ({ wch: w }))
      B['!rows'] = rows
      B['!margins'] = { left: 0.59375, right: 0, top: 0.7125000357627869, bottom: 0, header: 0.5, footer: 0.5 }
      B['!merges'] = bMerges
      B['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: br - 1, c: NCOL - 1 } })
    }

    fitLedgerSheet(P); fitLedgerSheet(B)   // 글자가 잘리지 않게 칸 너비·줄 높이 맞춤
    const wb = XLSX.utils.book_new()
    const ym = `${year}년 ${String(month).padStart(2, '0')}월`
    const dTag = withDeduct ? '_공제포함' : ''
    if (kind === 'alba') {
      if (albaRows.length === 0) return false
      XLSX.utils.book_append_sheet(wb, B, '사업소득지급대장')
      XLSX.writeFile(wb, `${ym} 사업소득지급대장_제출용${corpTag}${dTag}.xlsx`)
    } else {
      if (staffRows.length === 0) return false
      XLSX.utils.book_append_sheet(wb, P, '급여대장')
      XLSX.writeFile(wb, `${ym} 급여대장_제출용${corpTag}${dTag}.xlsx`)
    }
    return true
  }

  // ── 근무표(근무기록 확인서) 여러 명을 한 파일로 ── 한 사람이 한 페이지
  //   체크한 사람만 뽑는다. 아무도 안 골랐으면 그 법인 전원.
  // 근무표에서 빼는 사람: 지점 근무표를 짜지 않는 관리자 전용(_adminOnly) — 예: 익산 이태서(본사, 근무 기록 없음)
  function noWorkCal(r) { return !!((r.work_data || {})._adminOnly) }
  function printWorkCalendars(corpId) {
    const list = records
      .filter(r => !isRecordOnly(r) && !noWorkCal(r) && corpIdOfRecord(r) === corpId)
      .filter(r => (wcPicked[r.id] !== undefined ? wcPicked[r.id] : !anyPicked(corpId)))
      .sort((a, b) => a.branch.localeCompare(b.branch, 'ko') || a.emp_name.localeCompare(b.emp_name, 'ko'))
    if (list.length === 0) { alert('근무표로 뽑을 사람을 골라주세요.'); return }
    const corp = CORPS[corpId] || CORPS.etc
    const html = buildWorkCalendarHtml(list.map(r => ({
      year: Number(r.year), month: Number(r.month),
      name: r.emp_name, empType: r.emp_type,
      corpName: corp.short, branch: r.branch,
      workData: r.work_data || {},
    })), `${corp.label || '기타'}_${month}월_근무표`)
    const win = window.open('', '_blank')
    if (!win) { alert('팝업이 차단되었습니다. 팝업 허용 후 다시 시도해주세요.'); return }
    win.document.write(html); win.document.close()
  }
  // 그 법인에서 한 명이라도 체크했는지
  function anyPicked(corpId) {
    return records.some(r => corpIdOfRecord(r) === corpId && wcPicked[r.id])
  }

  // ── 이체 보드를 그대로 엑셀로 (전 지점을 옆으로 나열한 블록 + 상태별 색상) ──
  // kind: 'all' = 화면에서 고른 지급일 그대로 / 'staff' = 직원(10일)만 / 'alba' = 알바(15일)만
  //   ※ 한 사람이 직원+알바로 나뉘어 있어도 계좌가 같으면 한 줄로 합쳐지고(예: 김현준 + 김현준P3),
  //     그 합친 줄은 '직원'으로 분류돼 직원 엑셀에 합계 금액으로 딱 한 번만 나온다. (이중 이체 방지)
  //   onlyCorp 를 주면 그 법인(사업자) 지점만 — 법인이 다르면 이체도 따로 돌리기 때문
  function downloadTransferXlsx(kind = 'all', onlyCorp = null) {
    const pick = (u) => kind === 'staff' ? !isPay15(u)
                      : kind === 'alba'  ? isPay15(u)
                      : matchPayDay(u)
    const groups = branchesFor(branch)
      .map(b => ({ branch: b,
        units: unitsForBranch(b).filter(pick)
          .filter(u => !onlyCorp || u.recs.every(r => corpIdOfRecord(r) === onlyCorp)) }))
      .filter(g => g.units.length > 0)
      .map(g => ({
        branch: g.branch,
        count: g.units.length,
        sorted: [...g.units].sort((a, b) => unitRank(a) - unitRank(b) || unitNames(a).localeCompare(unitNames(b), 'ko')),
        total: g.units.reduce((s, u) => s + unitAmt(u), 0),
      }))
    if (groups.length === 0) {
      const who = onlyCorp ? `${(CORPS[onlyCorp] || CORPS.etc).short || '이 사업자'} ` : ''
      alert(kind === 'staff' ? `이 달에 ${who}10일 지급 대상이 없습니다.`
          : kind === 'alba'  ? `이 달에 ${who}15일 지급 대상이 없습니다.`
          : `이 달에 ${who}이체할 데이터가 없습니다.`)
      return
    }

    // 상태별 옅은 배경색(보기 편하라고만, 색 자체는 중요치 않음)
    const FILL = { '작성중': 'FDE9D0', '수정중': 'FFFFFF', '확정': 'FDF6C4', '이체완료': 'D6F1DE', '보류': 'ECDCFA' }
    // ── 지점별 세로 정렬: 한 지점씩 위→아래로, 각 표는 [구분·이름·금액·은행·계좌] 5칸 ──
    const COLS = 5
    const bd = { style: 'thin', color: { rgb: 'D9D2C5' } }
    const allBd = { top: bd, bottom: bd, left: bd, right: bd }
    const ws = {}, merges = []
    let maxR = 0, maxC = COLS - 1
    const put = (r, c, v, s) => {
      const t = typeof v === 'number' ? 'n' : 's'
      ws[XLSX.utils.encode_cell({ r, c })] = { v: (v === undefined || v === null) ? '' : v, t, s: s || {} }
      if (r > maxR) maxR = r
      if (c > maxC) maxC = c
    }
    const row5 = (r, vals, base) => vals.forEach((v, c) => put(r, c, v, typeof base === 'function' ? base(c) : base))
    // 수식 칸 — 엑셀에서 금액을 고치면 합계가 따라 바뀌게 (v 는 열었을 때 바로 보이는 값)
    const putF = (r, c, f, v, s) => {
      ws[XLSX.utils.encode_cell({ r, c })] = { t: typeof v === 'number' ? 'n' : 's', f, v, s: s || {} }
      if (r > maxR) maxR = r
      if (c > maxC) maxC = c
    }
    const A1 = (r, c) => XLSX.utils.encode_cell({ r, c })
    const sumCells = []             // 지점 합계 칸 주소들 → 전체 금액 = 이 칸들의 합

    // 제목 — 전체 금액을 맨 위에도 띄운다 (지점이 많으면 맨 아래 총액까지 내려가야 해서)
    const kindLabel = kind === 'staff' ? ' · 10일 지급' : kind === 'alba' ? ' · 15일 지급' : ''
    const grandCount = groups.reduce((s, g) => s + g.count, 0)
    const grandTotal = groups.reduce((s, g) => s + g.total, 0)
    const corpLabel = onlyCorp ? ((CORPS[onlyCorp] || CORPS.etc).short || '기타 사업장') : '전 지점'
    put(0, 0, `${year}년 ${month}월 인원 급여 (${corpLabel})${kindLabel}`,
        { font: { sz: 16, bold: true }, alignment: { vertical: 'center' } })
    for (let c = 1; c < COLS; c++) put(0, c, '', {})
    merges.push({ s: { r: 0, c: 0 }, e: { r: 0, c: COLS - 1 } })
    // 바로 아랫줄에 전체 금액 — 지점이 많으면 맨 아래 총액까지 내려가야 보여서 위에도 둔다
    const sumFill = { fgColor: { rgb: 'EDE5D2' } }
    put(1, 0, '', { fill: sumFill })
    put(1, 1, `전체 ${grandCount}건`, {
      fill: sumFill, font: { sz: 12, bold: true, color: { rgb: '5A5348' } },
      alignment: { horizontal: 'left', vertical: 'center' },
    })
    const topTotalStyle = {
      fill: sumFill, numFmt: '#,##0', alignment: { horizontal: 'right', vertical: 'center' },
      font: { sz: 15, bold: true, color: { rgb: '3F3A33' } },
    }   // 값은 아래에서 지점 합계 칸 주소가 다 정해진 뒤 수식으로 넣는다
    put(1, 3, '', { fill: sumFill })
    put(1, 4, '', { fill: sumFill })

    const rowH = []                 // 한 줄씩 시원하게 — 화면·인쇄 양쪽에서 읽기 편하게
    rowH[0] = 30; rowH[1] = 28; rowH[2] = 10
    let r = 3
    groups.forEach((g, gi) => {
      if (gi > 0) { rowH[r] = 12; r++ }   // 지점 사이 간격
      // 지점 제목 줄 (5칸 가로 병합) — 금액은 이 지점 합계 칸을 따라가게 수식
      const titleR = r
      put(r, 0, `${g.branch}   (${g.count}명 · ${g.total.toLocaleString()}원)`, {
        font: { sz: 13, bold: true, color: { rgb: 'FFFFFF' } },
        alignment: { horizontal: 'left', vertical: 'center' },
        fill: { fgColor: { rgb: '6B6357' } }, border: allBd,
      })
      for (let c = 1; c < COLS; c++) put(r, c, '', { fill: { fgColor: { rgb: '6B6357' } }, border: allBd })
      merges.push({ s: { r, c: 0 }, e: { r, c: COLS - 1 } })
      rowH[r] = 26; r++
      // 칸 제목(헤더) 줄
      row5(r, ['구분', '이름', '금액', '은행', '계좌번호'], c => ({
        font: { sz: 11, bold: true, color: { rgb: '5A5348' } },
        alignment: { horizontal: (c === 2) ? 'right' : (c === 0 || c === 3) ? 'center' : 'left', vertical: 'center' },
        fill: { fgColor: { rgb: 'EDE5D2' } }, border: allBd,
      }))
      rowH[r] = 22; r++
      // 사람 줄
      const firstR = r
      g.sorted.forEach(u => {
        const st = unitStatus(u)
        const a = splitAcct(u.account)
        const fill = { fgColor: { rgb: FILL[st] || 'FFFFFF' } }
        const mid = { vertical: 'center' }
        put(r, 0, unitIsAlba(u) ? 'pt' : '직원', { fill, alignment: { horizontal: 'center', vertical: 'center' }, font: { sz: 11, bold: true, color: { rgb: unitIsAlba(u) ? 'A06D12' : '4A5663' } }, border: allBd })
        put(r, 1, unitNames(u), { fill, font: { sz: 13 }, alignment: mid, border: allBd })
        put(r, 2, unitAmt(u), { fill, numFmt: '#,##0', alignment: { horizontal: 'right', vertical: 'center' }, font: { sz: 14, bold: true }, border: allBd })
        put(r, 3, a.bank, { fill, font: { sz: 11 }, alignment: { horizontal: 'center', vertical: 'center' }, border: allBd })
        put(r, 4, a.num, { fill, font: { sz: 13 }, alignment: mid, border: allBd })
        rowH[r] = 26; r++
      })
      // 합계 줄
      const tf = { fgColor: { rgb: 'F0EAD9' } }
      put(r, 0, '', { fill: tf, border: allBd })
      put(r, 1, '합계', { fill: tf, font: { sz: 13, bold: true }, alignment: { vertical: 'center' }, border: allBd })
      putF(r, 2, `SUM(${A1(firstR, 2)}:${A1(r - 1, 2)})`, g.total, { fill: tf, numFmt: '#,##0', alignment: { horizontal: 'right', vertical: 'center' }, font: { sz: 14, bold: true }, border: allBd })
      sumCells.push(A1(r, 2))
      const tCell = ws[A1(titleR, 0)]
      tCell.f = `"${g.branch}   (${g.count}명 · "&TEXT(${A1(r, 2)},"#,##0")&"원)"`
      put(r, 3, '', { fill: tf, border: allBd })
      put(r, 4, '', { fill: tf, border: allBd })
      rowH[r] = 26; r++
    })

    // ── 맨 아래 전체 총 금액 (이 엑셀에 담긴 모든 지점 합계) — 제목 줄과 같은 값 ──
    rowH[r] = 10; r++                      // 지점 합계와 떨어뜨리는 빈 줄
    const gf = { fgColor: { rgb: '6B6357' } }
    const gFont = { sz: 14, bold: true, color: { rgb: 'FFFFFF' } }
    put(r, 0, '', { fill: gf, border: allBd })
    put(r, 1, `전체 총 금액 (${grandCount}건)`, {
      fill: gf, font: gFont, alignment: { horizontal: 'left', vertical: 'center' }, border: allBd,
    })
    const grandF = sumCells.join('+')
    putF(r, 2, grandF, grandTotal, {
      fill: gf, numFmt: '#,##0', alignment: { horizontal: 'right', vertical: 'center' },
      font: { sz: 16, bold: true, color: { rgb: 'FFFFFF' } }, border: allBd,
    })
    putF(1, 2, grandF, grandTotal, topTotalStyle)   // 맨 위 전체 금액도 같은 수식
    put(r, 3, '', { fill: gf, border: allBd })
    put(r, 4, '', { fill: gf, border: allBd })
    rowH[r] = 34; r++

    ws['!cols'] = [{ wch: 7 }, { wch: 22 }, { wch: 16 }, { wch: 13 }, { wch: 28 }]
    ws['!rows'] = rowH.map(h => ({ hpt: h || 26 }))
    ws['!merges'] = merges
    ws['!margins'] = { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 }
    ws['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } })

    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, `${month}월`)
    // 파일명에 구분을 남긴다 (10일치·15일치를 따로 보관하기 좋게)
    const pdTag = kind === 'staff' ? '_10일지급'
                : kind === 'alba'  ? '_15일지급'
                : (payDay === 'staff' ? '_10일지급' : payDay === 'alba' ? '_15일지급' : '')
    const corpTag = onlyCorp ? ((CORPS[onlyCorp] || CORPS.etc).label || '기타') : '전지점'
    XLSX.writeFile(wb, `급여정리_${corpTag}_${year}년${month}월${pdTag}.xlsx`)
  }

  const css = `
    .md-wrap { max-width: 920px; margin: 0 auto; padding: 24px 18px 48px; font-family: 'Pretendard', 'DM Sans', sans-serif; color: #1a1a1a; }
    /* 이체 처리 화면: 가독성 위해 폭을 넓게 쓴다 (오른쪽 고정 메모와 겹치지 않게) */
    .md-wrap.tx-mode { max-width: 1180px; }
    .md-wrap.sm-wide { max-width: 1180px; }   /* 인건비 요약도 가로 넓게 */
    @media (min-width: 1200px) {
      .md-wrap.tx-mode { max-width: none; margin: 0; padding-left: 28px; padding-right: 360px; }
      .md-wrap.tx-board { padding-left: 12px; padding-right: 12px; }   /* 한눈에 보기: 양옆 여백 최소화, 전체 폭 사용 */
      .md-wrap.sm-wide { max-width: none; margin: 0; padding-left: 12px; padding-right: 12px; }
    }

    .md-back { background: #fff; border: 1px solid #e0ddd6; color: #555; font-size: 13px; cursor: pointer; padding: 8px 14px; border-radius: 8px; font-family: inherit; font-weight: 600; margin-bottom: 16px; }
    .md-back:hover { border-color: #1a1a1a; color: #1a1a1a; }

    /* 헤더 */
    .md-header { margin-bottom: 18px; }
    .md-brand { font-size: 10px; letter-spacing: 0.2em; color: #b8954a; margin-bottom: 4px; }
    .md-title-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; }
    .md-title { font-weight: 800; font-size: 30px; color: #1a1a1a; letter-spacing: -0.01em; }
    .md-title span { color: #b8954a; }

    /* 필터 */
    .md-filter { display: flex; flex-wrap: wrap; align-items: stretch; gap: 8px; margin-bottom: 16px; }
    .md-select {
      flex: 1 1 0; min-width: 110px;
      background: #fff; border: 1px solid #d0ccc5; color: #1a1a1a;
      border-radius: 8px; padding: 10px 30px 10px 12px; font-size: 13px;
      font-family: 'Pretendard', 'DM Sans', sans-serif; outline: none;
      -webkit-appearance: none; -moz-appearance: none; appearance: none;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
      background-repeat: no-repeat; background-position: right 11px center;
    }
    .md-select:focus { border-color: #b8954a; }
    .md-refresh {
      background: #fff; border: 1px solid #d0ccc5; border-radius: 8px;
      padding: 10px 16px; font-size: 12px; cursor: pointer;
      font-family: 'Pretendard', 'DM Sans', sans-serif; color: #666;
      display: flex; align-items: center; gap: 6px; white-space: nowrap;
    }
    .md-refresh:hover { border-color: #1a1a1a; color: #1a1a1a; }

    /* 히어로(월급/공제 요약) — 밝은 크림/골드 톤 */
    .md-hero { background: #fff; border: 1px solid #ebe9e4; border-radius: 14px; padding: 22px 24px; margin-bottom: 12px; }
    .md-hero-label { font-size: 11px; letter-spacing: 0.1em; color: #999; margin-bottom: 14px; }

    /* 공제 전 금액 → (공제) → 실지급액 두 갈래 카드 (전 지점·단일 지점 공통) */
    .md-money { display: flex; align-items: stretch; gap: 10px; }
    .md-money-card { flex: 1; min-width: 0; background: #faf8f3; border: 1px solid #efeadd; border-radius: 12px; padding: 16px 18px; }
    .md-money-card.primary { background: #fbf6ea; border-color: #ecdcb0; box-shadow: 0 2px 10px rgba(184,149,74,0.1); }
    .md-money-k { font-size: 12.5px; color: #7a7468; font-weight: 700; line-height: 1.35; }
    .md-money-k span { display: block; font-size: 10.5px; color: #aaa; font-weight: 500; margin-top: 1px; }
    .md-money-v { font-size: 26px; font-weight: 800; color: #1a1a1a; letter-spacing: -0.02em; margin-top: 9px; }
    .md-money-v.gold { color: #b8954a; }
    .md-money-v small { font-size: 13px; font-weight: 500; color: #b0a99a; margin-left: 2px; }
    .md-money-mid { flex: none; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 5px; text-align: center; padding: 0 8px; }
    .md-money-minus { font-size: 12.5px; font-weight: 700; color: #c0504a; white-space: nowrap; }
    .md-money-sub { font-size: 10px; color: #aaa; margin-top: 4px; white-space: nowrap; }
    @media (max-width: 640px) {
      .md-money { flex-direction: column; }
      .md-money-mid { flex-direction: row; gap: 10px; align-items: baseline; padding: 6px 0; }
    }

    /* 단일 지점: 인원·마감 간단 메타 줄 */
    .md-meta-line { display: flex; gap: 20px; flex-wrap: wrap; margin-bottom: 14px; font-size: 13px; color: #777; }
    .md-meta-line b { color: #1a1a1a; font-weight: 700; }
    .md-meta-line em { font-style: normal; color: #aaa; }
    .md-hero-val { font-size: 30px; font-weight: 700; color: #1a1a1a; letter-spacing: -0.01em; }
    .md-hero-val small { font-size: 14px; font-weight: 500; color: #b8954a; margin-left: 3px; }
    /* 공제 구분 (월급/4대보험/원천세/실지급) */
    .md-breakdown { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 16px; }
    .md-bd-item { background: #faf8f3; border: 1px solid #efeadd; border-radius: 10px; padding: 12px 14px; }
    .md-bd-k { font-size: 11px; color: #999; margin-bottom: 4px; }
    .md-bd-v { font-size: 16px; font-weight: 700; color: #1a1a1a; }
    .md-net { display: flex; justify-content: space-between; align-items: baseline; margin-top: 14px; padding-top: 14px; border-top: 1px solid #f0ede8; }
    .md-net-k { font-size: 12px; color: #999; }
    .md-net-v { font-size: 21px; font-weight: 700; color: #b8954a; }
    .md-split { display: flex; flex-direction: column; gap: 5px; margin-top: 12px; }
    .md-split span { font-size: 11.5px; color: #777; display: flex; align-items: center; }
    .md-split .dot { width: 7px; height: 7px; border-radius: 50%; margin-right: 6px; display: inline-block; flex: none; }
    .md-split .dot.staff { background: #b8954a; }
    .md-split .dot.alba { background: #c4c0b8; }

    /* 보조 KPI 2개 */
    .md-kpi-mini { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 20px; }
    .md-kpi { background: #fff; border: 1px solid #ebe9e4; border-radius: 12px; padding: 15px 16px; }
    .md-kpi-label { font-size: 10.5px; letter-spacing: 0.1em; color: #999; margin-bottom: 6px; }
    .md-kpi-val { font-size: 20px; font-weight: 700; color: #1a1a1a; }
    .md-kpi-val small { font-size: 12px; font-weight: 500; color: #999; margin-left: 2px; }

    /* 섹션 제목 + 내보내기 */
    .md-sec-head { display: flex; justify-content: space-between; align-items: center; margin: 4px 2px 10px; }
    .md-sec-title { font-size: 13px; font-weight: 700; color: #555; letter-spacing: 0.04em; }
    .md-export {
      background: #b8954a; border: none; border-radius: 8px; color: #fff;
      padding: 8px 13px; font-size: 11.5px; font-weight: 600; cursor: pointer;
      font-family: 'Pretendard', sans-serif; letter-spacing: 0.03em;
    }
    .md-export:hover { background: #a07f3a; }

    /* 지점별 보기 전환 탭 (월급 / 4대보험 / 원천세) */
    .md-metric-tabs { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; margin-bottom: 11px; }
    .md-metric-tab {
      background: #f4f2ed; border: 1px solid #e4e0d6; border-radius: 999px;
      padding: 7px 16px; font-size: 12.5px; font-weight: 700; color: #8a8377;
      cursor: pointer; font-family: 'Pretendard', sans-serif; transition: all 0.13s;
    }
    .md-metric-tab:hover { border-color: #cdb87f; color: #a07f3a; }
    .md-metric-tab.on { background: #b8954a; border-color: #b8954a; color: #fff; box-shadow: 0 2px 6px rgba(184,149,74,0.3); }
    .md-metric-sum { margin-left: auto; font-size: 12px; color: #888; }
    .md-metric-sum b { color: #1a1a1a; font-weight: 700; margin-left: 2px; }
    .md-metric-sum em { font-style: normal; color: #b09a6a; margin-left: 5px; font-size: 11px; }

    /* 지점별 비교 행 */
    .md-branch-row {
      background: #fff; border: 1px solid #ebe9e4; border-radius: 12px;
      padding: 15px 16px; margin-bottom: 9px; cursor: pointer;
      display: flex; align-items: center; gap: 14px; transition: all 0.15s;
    }
    .md-branch-row:hover { border-color: #b8954a; transform: translateY(-1px); box-shadow: 0 4px 14px rgba(0,0,0,0.05); }
    .md-branch-row.empty { opacity: 0.55; }
    .md-br-main { flex: 1; min-width: 0; }
    .md-br-name { font-size: 15px; font-weight: 700; color: #1a1a1a; margin-bottom: 3px; }
    .md-br-meta { font-size: 11.5px; color: #999; }
    .md-br-right { text-align: right; }
    .md-br-amt { font-size: 16px; font-weight: 700; color: #b8954a; letter-spacing: -0.01em; }
    .md-br-amt.ded { color: #c0504a; }   /* 공제(4대보험·원천세) = 붉은 계열로 비용 강조 */
    .md-br-amt small { font-size: 11px; color: #bbb; font-weight: 500; }
    .md-br-split { font-size: 10.5px; color: #aaa; margin-top: 3px; }
    .md-br-prog { margin-top: 5px; display: flex; align-items: center; gap: 6px; justify-content: flex-end; }
    .md-br-prog-bar { width: 60px; height: 5px; border-radius: 3px; background: #eee; overflow: hidden; }
    .md-br-prog-fill { height: 100%; background: #2ecc71; border-radius: 3px; }
    .md-br-prog-txt { font-size: 10px; color: #aaa; }
    .md-br-chev { color: #ccc; font-size: 18px; }

    /* 합계 카드 (단일 지점) */
    .md-summary-row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px; margin-bottom: 12px; }
    .md-summary-card { background: #fff; border: 1px solid #ebe9e4; border-radius: 10px; padding: 14px 16px; }
    .md-summary-label { font-size: 10px; letter-spacing: 0.1em; color: #999; margin-bottom: 6px; }
    .md-summary-val { font-size: 18px; font-weight: 700; color: #1a1a1a; }
    .md-summary-val.gold { color: #b8954a; }
    .md-summary-val small { font-size: 11px; color: #aaa; font-weight: 500; }

    /* 단일 지점: 월급 − 공제 = 실지급 흐름 */
    .md-flow {
      display: flex; align-items: stretch; gap: 6px; margin-bottom: 12px;
      background: #fff; border: 1px solid #ebe9e4; border-radius: 12px; padding: 14px 12px;
    }
    .md-flow-item { flex: 1; min-width: 0; text-align: center; display: flex; flex-direction: column; justify-content: center; gap: 5px; }
    .md-flow-k { font-size: 10.5px; color: #999; white-space: nowrap; }
    .md-flow-v { font-size: 15px; font-weight: 700; color: #1a1a1a; white-space: nowrap; letter-spacing: -0.01em; }
    .md-flow-v.minus { color: #c0504a; }       /* 공제 = 빠지는 돈, 붉은색 */
    .md-flow-v.gold { color: #b8954a; }
    .md-flow-op { flex: none; display: flex; align-items: center; color: #c4bda8; font-size: 18px; font-weight: 700; }
    .md-flow-item.result { background: #fbf6ea; border-radius: 9px; padding: 8px 6px; }
    .md-flow-item.result .md-flow-k { color: #a98a3e; font-weight: 700; }
    .md-flow-item.result .md-flow-v { font-size: 17px; }
    @media (max-width: 640px) {
      .md-flow { flex-wrap: wrap; }
      .md-flow-item { flex: 1 1 40%; }
      .md-flow-op { flex: 1 1 100%; justify-content: center; }
    }

    /* 직원/알바 금액 분리 (단일 지점) */
    .md-split-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 20px; }
    .md-split-card { background: #fff; border: 1px solid #ebe9e4; border-radius: 10px; padding: 14px 16px; }
    .md-split-tag { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: 0.04em; padding: 3px 9px; border-radius: 20px; margin-bottom: 8px; }
    .md-split-tag.staff { background: #e3dfd5; color: #6b6253; }
    .md-split-tag.alba { background: #ece0c9; color: #9c7f44; }
    .md-split-line { display: flex; justify-content: space-between; align-items: baseline; padding: 3px 0; }
    .md-split-k { font-size: 11px; color: #999; letter-spacing: 0.04em; }
    .md-split-v { font-size: 16px; font-weight: 700; color: #1a1a1a; }
    .md-split-v.gold { color: #b8954a; }

    .md-back-inline { background: none; border: none; color: #888; font-size: 13px; cursor: pointer; padding: 4px 0; margin-bottom: 10px; font-family: 'Pretendard', sans-serif; font-weight: 500; }
    .md-back-inline:hover { color: #1a1a1a; }

    /* 직원 카드 */
    .md-emp { background: #fff; border: 1px solid #ebe9e4; border-radius: 12px; padding: 16px; margin-bottom: 10px; position: relative; }
    .md-emp-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 12px; }
    .md-badge { font-size: 10px; font-weight: 600; letter-spacing: 0.1em; padding: 3px 8px; border-radius: 20px; margin-bottom: 4px; display: inline-block; }
    .md-badge.staff { background: #e3dfd5; color: #6b6253; }
    .md-badge.alba { background: #ece0c9; color: #9c7f44; }
    .md-emp-name { font-size: 17px; font-weight: 700; color: #1a1a1a; }
    .md-status { display: flex; flex-direction: column; align-items: center; gap: 4px; }
    .md-dot { width: 12px; height: 12px; border-radius: 50%; }
    .md-dot.final { background: #2ecc71; box-shadow: 0 0 8px #2ecc71; }
    .md-dot.saved { background: #f1c40f; box-shadow: 0 0 8px #f1c40f; }
    .md-status-lbl { font-size: 10px; font-weight: 600; }
    .md-status-lbl.final { color: #2ecc71; }
    .md-status-lbl.saved { color: #f39c12; }
    .md-pay-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px; }
    .md-pay-label { font-size: 10px; color: #999; letter-spacing: 0.08em; margin-bottom: 2px; }
    .md-pay-val { font-size: 13px; font-weight: 600; color: #1a1a1a; }
    .md-emp-foot { border-top: 1px solid #f0ede8; padding-top: 12px; display: flex; justify-content: space-between; align-items: center; }
    .md-total-lbl { font-size: 11px; color: #999; letter-spacing: 0.1em; }
    .md-total-val { font-size: 22px; color: #b8954a; font-weight: 700; letter-spacing: -0.01em; }
    .md-del { position: absolute; top: 14px; right: 14px; background: none; border: none; color: #ddd; font-size: 16px; cursor: pointer; padding: 2px 6px; }
    .md-del:hover { color: #e05555; }

    .md-empty { text-align: center; color: #bbb; padding: 40px 0; font-size: 13px; letter-spacing: 0.05em; }
    .md-loading { text-align: center; color: #bbb; padding: 40px 0; font-size: 12px; letter-spacing: 0.1em; }

    /* 보기 전환 탭 */
    .md-tabs { display: flex; gap: 8px; margin-bottom: 16px; }
    .md-tab {
      flex: 1; background: #fff; border: 1px solid #e0ddd6; color: #888;
      border-radius: 10px; padding: 8px 12px; font-size: 13px; font-weight: 600;
      cursor: pointer; font-family: 'Pretendard', 'DM Sans', sans-serif; transition: all 0.15s;
    }
    .md-tab:hover { border-color: #b8954a; color: #1a1a1a; }
    .md-tab.on { background: #b8954a; border-color: #b8954a; color: #fff; }

    /* 지점 비밀번호 모음 (숨김 토글) */
    .md-pw { margin-bottom: 16px; }
    .md-pw-toggle {
      background: #fff; border: 1px dashed #d8cfa8; color: #8a7a4a;
      border-radius: 10px; padding: 9px 14px; font-size: 12.5px; font-weight: 700;
      cursor: pointer; font-family: 'Pretendard', sans-serif;
    }
    .md-pw-toggle:hover { border-style: solid; border-color: #b8954a; color: #a07f3a; }
    .md-pw-body { margin-top: 10px; background: #fffdf6; border: 1px solid #ece4cf; border-radius: 12px; padding: 14px 16px; }
    .md-pw-note { font-size: 11px; color: #a99668; margin-bottom: 10px; }
    .md-pw-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 8px; }
    .md-pw-item { display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #fff; border: 1px solid #eee5cf; border-radius: 8px; padding: 9px 12px; }
    .md-pw-name { font-size: 13px; font-weight: 700; color: #1a1a1a; }
    .md-pw-code { font-size: 13px; font-weight: 700; color: #b8954a; font-family: 'DM Mono', monospace; letter-spacing: 0.02em; }
    @media (max-width: 640px) { .md-pw-grid { grid-template-columns: 1fr; } }

    /* ───── 이체 처리 ───── */
    /* 지급일 탭 — 매니저·직원 10일 / 알바 15일 */
    .payday-tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 14px; }
    @media (max-width: 720px) { .payday-tabs { grid-template-columns: 1fr; } }
    .payday-tab {
      background: #fff; border: 1px solid #e6e3dd; border-radius: 12px; padding: 12px 16px;
      cursor: pointer; text-align: left; font-family: 'Pretendard', sans-serif; transition: all 0.15s;
      display: flex; flex-direction: column; gap: 3px;
    }
    .payday-tab:hover { border-color: #d4b87a; }
    .payday-tab .pd-t { font-size: 13px; font-weight: 700; color: #6b6560; }
    .payday-tab .pd-n { font-size: 12px; color: #a8a29a; font-variant-numeric: tabular-nums; }
    .payday-tab.on { border-color: #b8954a; background: #fdfaf3; box-shadow: 0 0 0 1px #b8954a inset; }
    .payday-tab.on .pd-t { color: #8a6d24; }
    .payday-tab.on .pd-n { color: #b08c45; }
    .payday-tab.on.alba { border-color: #3f7d5a; background: #f4faf6; box-shadow: 0 0 0 1px #3f7d5a inset; }
    .payday-tab.on.alba .pd-t { color: #2f6b49; }
    .payday-tab.on.alba .pd-n { color: #4d8a68; }
    .tx-stats { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin-bottom: 14px; }
    .tx-stat { background: #fff; border: 1px solid #ebe9e4; border-radius: 12px; padding: 11px 18px; }
    .tx-stat-k { font-size: 11px; letter-spacing: 0.06em; color: #999; margin-bottom: 4px; }
    .tx-stat-v { font-size: 22px; font-weight: 800; color: #1a1a1a; letter-spacing: -0.01em; }
    .tx-stat-v small { font-size: 12px; font-weight: 500; color: #aaa; margin-left: 3px; }
    .tx-stat-v.done { color: #2f7d54; }   /* 완료 금액: 차분한 초록 */
    /* 세금·보험 요약: 3칸 · 이체액보다 한 단계 작게 (주인공은 이체 금액) */
    .tx-stats.tx-stats-3 { grid-template-columns: repeat(3, 1fr); }
    .tx-stat-v.sm { font-size: 18px; }
    /* 회사 부담분: 급여와 별개로 나가는 돈이라 살짝 구분되게 */
    .tx-stats.tx-stats-2co { grid-template-columns: repeat(2, 1fr); }
    .tx-stat.co { background: #fdfaf3; border-color: #ecdcb0; }
    @media (max-width: 720px) { .tx-stats.tx-stats-3, .tx-stats.tx-stats-2co { grid-template-columns: 1fr; } }
    .tx-stat-bar { margin-top: 10px; height: 6px; border-radius: 4px; background: #eee; overflow: hidden; }
    .tx-stat-fill { height: 100%; background: #6fae87; border-radius: 4px; transition: width 0.3s; }

    /* 상태 필터 칩: 전 지점을 상태별로 모아보기 */
    /* 보기 방식 토글 (상세 / 한눈에) */
    .tx-layout { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
    .tx-lbtn { font-size: 13px; font-weight: 700; color: #6b6760; background: #fff; border: 1.5px solid #e2ddd2; border-radius: 999px; padding: 8px 16px; cursor: pointer; transition: all .15s; }
    .tx-lbtn:hover { border-color: #c2a45e; color: #1a1a1a; }
    .tx-lbtn.on { color: #fff; background: #5a8a6a; border-color: #5a8a6a; box-shadow: 0 2px 6px rgba(90,138,106,0.3); }
    .tx-legend { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .tx-lg { font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 6px; border: 1px solid #e2ded5; color: #3a352e; }
    .tx-lg-note { font-size: 11px; color: #9a9286; margin-left: 4px; }

    /* 보드 상단 바: 색상 안내 + 엑셀 다운로드 */
    .tx-board-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 8px; }
    .tx-progress { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: #6b6760; white-space: nowrap; }
    .tx-progress b { font-size: 14px; font-weight: 800; color: #1a1a1a; }
    .tx-progress-bar { width: 90px; height: 6px; border-radius: 4px; background: #e8e6e0; overflow: hidden; }
    .tx-progress-fill { display: block; height: 100%; background: #6fae87; border-radius: 4px; transition: width .3s; }
    .tx-xlsx { font-size: 13px; font-weight: 800; color: #fff; background: #1d7044; border: none; border-radius: 999px; padding: 9px 18px; cursor: pointer; box-shadow: 0 2px 6px rgba(29,112,68,0.3); transition: background .15s; }
    .tx-xlsx:hover { background: #155634; }
    /* 엑셀 버튼 3종: 직원(10일) · 알바(15일) · 전체 */
    .tx-xlsx-group { display: inline-flex; gap: 6px; flex-wrap: wrap; }
    .tx-xlsx.alba { background: #b07a1e; box-shadow: 0 2px 6px rgba(176,122,30,0.3); }
    .tx-xlsx.alba:hover { background: #8d6116; }
    .tx-xlsx.all { background: #6b7785; box-shadow: 0 2px 6px rgba(107,119,133,0.3); padding: 9px 14px; }
    .tx-xlsx.all:hover { background: #55606c; }
    .tx-xlsx.tax { background: #3f5b8a; box-shadow: 0 2px 6px rgba(63,91,138,0.3); }
    .tx-xlsx.tax:hover { background: #32496e; }
    .tx-xlsx.tax2 { background: #7a5ea8; box-shadow: 0 2px 6px rgba(122,94,168,0.3); }
    .tx-xlsx.tax2:hover { background: #63498c; }
    .tx-board-note { font-size: 12px; color: #9a9286; margin: 0 2px 14px; }

    /* ── 한눈에 보기 보드(스프레드시트 스타일): 전 지점을 압축한 다단 그리드 ── */
    /* 칸 너비를 카드 전체에 고정 → 모든 줄이 세로로 딱 맞게 정렬(엑셀 느낌) */
    /* ── 사업자(법인) 묶음 머리말 ── 어느 법인 급여인지 보드에서 바로 보이게 */
    /* ── 요약: 사업자(법인)별 카드 ── */
    .md-corp-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .md-corp-card { background: #fff; border: 1px solid #e2ded5; border-top: 4px solid #6b6357; border-radius: 12px; padding: 14px 16px; }
    .md-corp-card-head { display: flex; align-items: baseline; gap: 9px; margin-bottom: 3px; }
    .md-corp-card-name { font-size: 16px; font-weight: 800; color: #3f3a33; letter-spacing: -0.02em; }
    .md-corp-card-sub { font-size: 11.5px; color: #a89f92; font-weight: 600; }
    .md-corp-card-br { font-size: 11.5px; color: #a89f92; margin-bottom: 11px; line-height: 1.5; }
    .md-corp-row { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; padding: 5px 0; font-size: 13px; color: #5a5348; }
    .md-corp-row b { font-variant-numeric: tabular-nums; font-weight: 700; color: #1a1a1a; }
    .md-corp-row.minus { color: #c0504a; } .md-corp-row.minus b { color: #c0504a; font-weight: 600; }
    .md-corp-row.net { margin-top: 5px; padding-top: 9px; border-top: 1px solid #ece8e0; font-weight: 700; }
    .md-corp-row.net b { font-size: 17px; color: #b8954a; }
    .md-corp-row.sub { padding-top: 7px; font-size: 11.5px; color: #a89f92; }
    /* ── 세무사 제출용 다운로드 ── */
    .tax-dl { margin: 10px 0 14px; padding: 12px 14px; background: #fff; border: 1px solid #e2ded5; border-radius: 11px; }
    .tax-dl-head { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 10px; padding-bottom: 9px; border-bottom: 1px solid #efebe3; }
    .tax-dl-title { font-size: 13.5px; font-weight: 800; color: #3f3a33; }
    .tax-dl-chk { display: flex; align-items: center; gap: 6px; font-size: 12.5px; color: #5a5348; cursor: pointer; }
    .tax-dl-hint { color: #a8a096; font-size: 11.5px; }
    .tx-xlsx-hint { font-size: 12px; color: #a8a096; font-weight: 600; align-self: center; }
    .tx-xlsx.wc { background: #4a7c59; box-shadow: 0 2px 6px rgba(74,124,89,0.3); }
    .tx-xlsx.wc:hover { background: #3c6648; }
    .wc-toggle { padding: 4px 11px; border-radius: 7px; border: 1px solid #ddd7ca; background: #faf8f3; font-size: 12px; font-weight: 600; color: #6b6357; cursor: pointer; }
    .wc-toggle:hover { background: #f0ece3; }
    .wc-pick { margin: 2px 0 8px; }
    .wc-branch { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; padding: 5px 0; border-bottom: 1px dashed #efebe3; }
    .wc-all { min-width: 120px; text-align: left; padding: 3px 7px; border: none; background: none; font-size: 12px; font-weight: 700; color: #5a5348; cursor: pointer; }
    .wc-all:hover { color: #b8954a; }
    .wc-chip { display: inline-flex; align-items: center; gap: 4px; padding: 3px 9px; border-radius: 999px; border: 1px solid #e0dbd0; background: #fff; font-size: 12px; color: #6b6357; cursor: pointer; }
    .wc-chip.on { background: #eef5f0; border-color: #a9c9b5; color: #35624a; font-weight: 600; }
    .wc-chip input { margin: 0; }
    .tax-dl-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 5px 0; }
    .tax-dl-corp { min-width: 130px; font-size: 13px; font-weight: 800; color: #3f3a33; }
    @media (max-width: 640px) { .tax-dl-corp { min-width: 100%; margin-bottom: 2px; } }
    .bd-corp { margin-bottom: 6px; }
    .bd-corp-head { display: flex; align-items: center; gap: 10px; margin: 0 0 9px; padding: 9px 14px;
      background: #f0ece3; border: 1px solid #ddd7ca; border-left: 5px solid #6b6357; border-radius: 9px; }
    .bd-corp-name { font-size: 15px; font-weight: 800; color: #3f3a33; letter-spacing: -0.02em; }
    .bd-corp-sub { font-size: 11.5px; font-weight: 600; color: #8a8273; padding: 2px 8px; border-radius: 999px; background: #fff; border: 1px solid #ddd7ca; }
    .bd-corp-amt { margin-left: auto; font-size: 14px; font-weight: 800; color: #3f3a33; }
    .bd-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(400px, 1fr)); gap: 10px; align-items: start; margin-bottom: 20px; }
    .bd-card { background: #fff; border: 1px solid #d8d3c8; border-radius: 9px; overflow: hidden; }
    .bd-head { display: flex; align-items: center; gap: 7px; padding: 5px 10px; background: #f3efe6; border-bottom: 1px solid #d8d3c8; }
    .bd-bname { font-size: 12.5px; font-weight: 800; color: #1a1a1a; }
    /* 지점명 클릭 = 그 지점만 보기 */
    .bd-bname-link { cursor: pointer; transition: color 0.15s; }
    .bd-bname-link:hover { color: #b8954a; text-decoration: underline; }
    .bd-bname-arrow { color: #c4b58c; font-weight: 700; }
    .bd-bcount { margin-left: auto; font-size: 10.5px; font-weight: 700; color: #8a8170; }
    .bd-allbtn { font-size: 10px; font-weight: 700; color: #fff; background: #2f7d54; border: none; border-radius: 6px; padding: 3px 8px; cursor: pointer; white-space: nowrap; transition: background .12s; }
    .bd-allbtn:hover { background: #245f40; }
    .bd-allbtn.done { background: #fff; color: #2f7d54; border: 1px solid #bcd9c8; }
    .bd-allbtn.done:hover { background: #f0f7f2; }
    .bd-rows { display: flex; flex-direction: column; }
    /* 고정 칸: [pt/직원 34px] [이름 1fr] [금액 78px] [은행 56px] [계좌 2fr] */
    .bd-row { display: grid; grid-template-columns: 34px minmax(50px, 1fr) 78px 56px minmax(150px, 2fr);
      align-items: center; column-gap: 6px;
      padding: 0 8px; height: 24px; border-bottom: 1px solid #ececec; cursor: pointer; transition: filter .1s; }
    .bd-row:last-child { border-bottom: none; }
    .bd-row:hover { filter: brightness(0.95); }
    .bd-pt { font-size: 9px; font-weight: 700; text-align: center; border-radius: 3px; padding: 1px 0; }
    .bd-pt.alba { color: #fff; background: #c79026; }
    .bd-pt.staff { color: #6b7785; background: #e7ecf2; }
    .bd-name { font-size: 11.5px; font-weight: 500; color: #1a1a1a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    /* 이름 클릭 = 그 사람 근무 달력 열기 */
    .bd-ao { margin-left: 4px; font-size: 9px; font-weight: 600; color: #8a6d24; background: #f3ead3; border-radius: 3px; padding: 1px 3px; vertical-align: 1px; }
    .bd-name-link { cursor: pointer; text-decoration: underline; text-decoration-color: #d8cfb4; text-underline-offset: 2px; }
    .bd-name-link:hover { color: #8a6d24; text-decoration-color: #b8954a; }
    .bd-amt { font-size: 11.5px; font-weight: 500; color: #111; text-align: right; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; }
    .bd-bank { font-size: 10px; font-weight: 500; color: #555; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .bd-acct { font-size: 10.5px; font-weight: 500; color: #555; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      cursor: pointer; border-radius: 3px; padding: 1px 2px; font-variant-numeric: tabular-nums; }
    .bd-acct:hover { background: rgba(0,0,0,0.08); text-decoration: underline; }
    .bd-acct.empty { color: #b9b3a6; cursor: default; font-style: italic; }
    .bd-acct.empty:hover { background: none; text-decoration: none; }
    /* 상태별 배경색 (스프레드시트와 동일 규칙) */
    .bd-row.st-작성중,  .tx-lg.st-작성중  { background: #fde9d0; }
    .bd-row.st-수정중,  .tx-lg.st-수정중  { background: #ffffff; }
    .bd-row.st-확정,    .tx-lg.st-확정    { background: #fdf6c4; }
    .bd-row.st-이체완료, .tx-lg.st-이체완료 { background: #d6f1de; }
    .bd-row.st-보류,    .tx-lg.st-보류    { background: #ecdcfa; }
    /* 합계 줄도 같은 칸 격자에 맞춰 금액이 위와 정렬되도록 */
    .bd-total { display: grid; grid-template-columns: 34px minmax(50px, 1fr) 78px 56px minmax(150px, 2fr);
      align-items: center; column-gap: 6px; padding: 0 8px; height: 26px; background: #f3efe6; border-top: 2px solid #d8d3c8; }
    .bd-total .bd-total-k { grid-column: 1 / 3; font-size: 10.5px; font-weight: 700; color: #8a8170; }
    .bd-total .bd-total-v { grid-column: 3 / 4; text-align: right; font-size: 11.5px; font-weight: 800; color: #1a1a1a; font-variant-numeric: tabular-nums; }

    /* 지점 선택 바 */
    .tx-branchbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; padding: 10px 12px; background: #faf8f3; border: 1px solid #ece6da; border-radius: 12px; }
    .tx-branchbar-label { font-size: 12px; font-weight: 800; color: #9a8f78; margin-right: 2px; }
    .tx-bchip { font-size: 13px; font-weight: 700; color: #6b6760; background: #fff; border: 1.5px solid #e2ddd2; border-radius: 999px; padding: 7px 15px; cursor: pointer; transition: all .15s; }
    .tx-bchip:hover { border-color: #c2a45e; color: #1a1a1a; }
    .tx-bchip.on { color: #fff; background: #b8954a; border-color: #b8954a; box-shadow: 0 2px 6px rgba(184,149,74,0.3); }

    .tx-filter { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; padding: 0 2px; }
    .tx-fchip { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600;
      color: #5f5a52; background: #fff; border: 1.5px solid #e7e3da; border-radius: 999px;
      padding: 8px 14px; cursor: pointer; transition: all .15s; }
    .tx-fchip:hover { border-color: #cbc4b6; }
    .tx-fchip em { font-style: normal; font-size: 12px; font-weight: 700; color: #6b6760;
      background: #f0eee9; border-radius: 999px; padding: 1px 7px; }
    /* 상태별 카운트 배지에 색을 입혀 한눈에 구분 */
    .tx-fchip.수정중 em { color: #2f6bbf; background: #e8f0fb; }
    .tx-fchip.확정 em { color: #b07a1e; background: #fbf2dd; }
    .tx-fchip.이체완료 em { color: #1f9d57; background: #e3f4ea; }
    .tx-fchip.보류 em { color: #8a5cc4; background: #f0eafa; }
    .tx-fchip.on { color: #fff; }
    .tx-fchip.on em { color: #fff; background: rgba(255,255,255,0.25); }
    .tx-fchip.all.on { background: #b8954a; border-color: #b8954a; }
    .tx-fchip.작성중.on { background: #6b6760; border-color: #6b6760; }
    .tx-fchip.수정중.on { background: #2f6bbf; border-color: #2f6bbf; }
    .tx-fchip.확정.on { background: #c69a32; border-color: #c69a32; }
    .tx-fchip.이체완료.on { background: #1f9d57; border-color: #1f9d57; }
    .tx-fchip.보류.on { background: #8a5cc4; border-color: #8a5cc4; }

    .tx-hint { font-size: 11.5px; color: #aaa; margin: 4px 2px 12px; }
    .tx-warn { font-size: 12px; color: #b06a1a; background: #fdf3e6; border: 1px solid #f0d8b8; border-radius: 8px; padding: 10px 12px; margin-bottom: 12px; }
    .tx-warn b { font-family: monospace; }

    .tx-group { margin-bottom: 16px; }
    .tx-group-head { display: flex; align-items: center; gap: 10px; padding: 0 4px 7px; }
    .tx-group-name { font-size: 13px; font-weight: 700; color: #1a1a1a; }
    .tx-group-meta { font-size: 11.5px; color: #999; margin-left: auto; }
    /* 지점 일괄 변경 드롭다운 */
    .tx-bulk {
      flex: none; font-size: 11.5px; font-weight: 600; color: #7a756c;
      background: #f7f5f0; border: 1px solid #e2ded5; border-radius: 7px;
      padding: 5px 26px 5px 10px; cursor: pointer; font-family: inherit; outline: none;
      -webkit-appearance: none; -moz-appearance: none; appearance: none;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23999' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
      background-repeat: no-repeat; background-position: right 8px center;
    }
    .tx-bulk:hover { border-color: #b8954a; color: #b8954a; }

    .tx-row {
      display: flex; align-items: center; gap: 10px 12px; flex-wrap: wrap;
      background: #fff; border: 1px solid #ebe9e4; border-left-width: 5px;
      border-radius: 10px; padding: 11px 13px; margin-bottom: 7px;
    }
    /* 행 왼쪽 바 = 상태 색 (한눈에 진행 단계 구분) */
    .tx-row.st-작성중 { border-left-color: #cfcabf; }
    .tx-row.st-수정중 { border-left-color: #6ba1e6; }
    .tx-row.st-확정   { border-left-color: #e0bf6a; }
    .tx-row.st-이체완료 { border-left-color: #5cc189; background: #f7fbf8; }
    .tx-row.st-보류 { border-left-color: #b89ce0; background: #faf8fd; }
    /* 퇴직금 포함 행 = 살짝 강조 (따뜻한 금색 배경 + 안쪽 라인) */
    .tx-row.has-sev { background: #fff9ec; box-shadow: inset 0 0 0 1px #f0e0b8; }
    .tx-row.st-이체완료.has-sev { background: #f4f8ee; }

    .tx-status {
      flex: none; width: 82px; padding: 7px 20px 7px 8px; border-radius: 7px;
      font-size: 11.5px; font-weight: 700; cursor: pointer; font-family: inherit;
      border: 1px solid transparent; transition: all 0.12s; outline: none;
      text-align: center; text-align-last: center;
      -webkit-appearance: none; -moz-appearance: none; appearance: none;
      background-repeat: no-repeat; background-position: right 6px center; background-size: 11px;
    }
    .tx-status.작성중 { background-color: #f1f0ec; color: #6b6560; border-color: #e2ded5; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%236b6560' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E"); }
    .tx-status.수정중 { background-color: #e8f0fb; color: #2f6bbf; border-color: #cfe0f5; }
    .tx-status.확정   { background-color: #fbf0d6; color: #a9781a; border-color: #f0dca8; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23a9781a' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E"); }
    .tx-status.이체완료 { background-color: #e3f4ea; color: #1f9d57; border-color: #c3e6d1; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%231f9d57' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E"); }
    .tx-status.보류 { background-color: #f0eafa; color: #7a4cb8; border-color: #e0d2f2; background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%237a4cb8' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E"); }
    .tx-status:hover { filter: brightness(0.97); }

    /* 이름 + 직원/알바 배지: 넉넉한 폭으로 한눈에 */
    .tx-name-wrap { flex: none; width: 190px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .tx-name { font-size: 15px; font-weight: 800; color: #1a1a1a; white-space: nowrap; }
    .tx-pt { flex: none; font-size: 10px; font-weight: 700; color: #847e73; background: #efede8; padding: 2px 8px; border-radius: 10px; white-space: nowrap; }
    .tx-pt.staff { color: #2f6bbf; background: #eaf2fc; }   /* 직원(4대보험) = 파랑 */
    .tx-pt.alba  { color: #b07a1e; background: #fbf3e2; }   /* 알바(3.3%) = 호박색 */
    .tx-pt.merge { color: #5e6b78; background: #eaeef2; }
    .tx-pt.sev { color: #fff; background: #d9a441; box-shadow: 0 1px 2px rgba(180,140,40,0.35); }   /* 퇴직금 포함 = 금색 배지 */

    /* 공제 배지: 한 줄 고정 폭 (직원=공제없음+4대보험 2개도 한 줄에) */
    .tx-ded-wrap { flex: none; width: 128px; display: flex; flex-wrap: nowrap; gap: 4px; }
    .tx-ded { font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 6px; white-space: nowrap; border: 1px solid #e2ded5; color: #6b6760; background: #f4f2ed; }
    .tx-ded.four { color: #2f6bbf; background: #eaf2fc; border-color: #cfe0f5; }    /* 4대보험 = 파랑 */
    .tx-ded.three { color: #b07a1e; background: #fbf3e2; border-color: #f0e0bd; }   /* 3.3% = 호박색 */
    .tx-ded.none { color: #c0504a; background: #fbecea; border-color: #f3d4d0; }    /* 공제없음 = 적색 */

    /* 계좌 칸: 행 전체 너비를 차지하는 별도 줄 → 은행명+계좌번호가 항상 한 줄에 다 보임 */
    .tx-acct-wrap { order: 10; flex: 1 1 100%; width: 100%; min-width: 0; display: flex; align-items: center; gap: 8px; flex-wrap: nowrap;
      margin-top: 2px; padding: 7px 10px; background: #f8f7f3; border: 1px solid #ece9e2; border-radius: 8px; }
    .tx-acct { flex: 1 1 auto; min-width: 0; font-size: 14px; color: #222; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; line-height: 1.3; letter-spacing: -0.01em; }
    .tx-acct.empty { color: #a8794a; font-weight: 500; }
    .tx-copy { flex: none; background: #f3f1ec; border: 1px solid #e0ddd6; color: #777; font-size: 10.5px; font-weight: 600; padding: 4px 8px; border-radius: 6px; cursor: pointer; font-family: inherit; }
    .tx-copy:hover { border-color: #b8954a; color: #b8954a; }
    .tx-acct-edit { flex: none; background: #fff; border: 1px solid #d8cba3; color: #b8954a; font-size: 10.5px; font-weight: 700; padding: 4px 9px; border-radius: 6px; cursor: pointer; font-family: inherit; }
    .tx-acct-edit:hover { background: #b8954a; color: #fff; border-color: #b8954a; }
    .tx-acct-input { flex: 1; min-width: 230px; font-size: 12.5px; color: #333; padding: 7px 10px; border: 1.5px solid #b8954a; border-radius: 7px; font-family: inherit; outline: none; }
    .tx-acct-save { flex: none; background: #b8954a; border: none; color: #fff; font-size: 11px; font-weight: 700; padding: 6px 11px; border-radius: 6px; cursor: pointer; font-family: inherit; }
    .tx-acct-save:disabled { opacity: 0.6; cursor: default; }
    .tx-acct-cancel { flex: none; background: #f3f1ec; border: 1px solid #e0ddd6; color: #777; font-size: 11px; font-weight: 600; padding: 6px 10px; border-radius: 6px; cursor: pointer; font-family: inherit; }

    /* 이체금액 칸: '이체금액' 라벨 + 큰 금액 + 공제 분해 줄 (오른쪽 정렬) */
    .tx-amt { flex: none; width: 220px; text-align: right; letter-spacing: -0.01em;
      background: #fcfaf4; border: 1px solid #efe7d4; border-radius: 10px; padding: 8px 12px; }
    .tx-amt.has-sev { width: 220px; }
    .tx-amt-label { font-size: 10.5px; font-weight: 800; color: #b8954a; letter-spacing: 0.02em; margin-bottom: 1px; }
    .tx-amt-num { font-size: 19px; font-weight: 800; color: #1a1a1a; line-height: 1.1; }
    .tx-amt-num small { font-size: 11px; color: #b0a890; font-weight: 600; margin-left: 2px; }
    .tx-amt small { font-size: 10.5px; color: #bbb; font-weight: 500; margin-left: 2px; }
    .tx-amt-break { margin-top: 4px; font-size: 10.5px; font-weight: 600; color: #b08a2e; white-space: nowrap; letter-spacing: 0; }
    /* 공제 분해 줄: 4대보험=파랑 / 3.3%=호박색 / 공제없음=적색 (배지와 같은 색으로 확실히 구분) */
    .tx-amt-break.ded { display: inline-block; margin-top: 3px; padding: 1px 7px; border-radius: 6px; font-weight: 700; border: 1px solid #e2ded5; }
    .tx-amt-break.ded.four  { color: #2f6bbf; background: #eaf2fc; border-color: #cfe0f5; }
    .tx-amt-break.ded.three { color: #b07a1e; background: #fbf3e2; border-color: #f0e0bd; }
    .tx-amt-break.ded.none  { color: #c0504a; background: #fbecea; border-color: #f3d4d0; }

    /* 비고: 담당자가 메모를 적는 칸 (행 오른쪽 끝) */
    .tx-note { flex: 1 1 150px; min-width: 130px; }
    /* 비고: 비어 있을 때도 눈에 띄게(점선 테두리), 내용이 있으면 노란색으로 확실히 강조 */
    .tx-note-input { width: 100%; font-size: 12px; color: #444; padding: 7px 9px; border: 1.5px dashed #d8cfa8; border-radius: 7px; font-family: inherit; outline: none; background: #fffdf3; transition: all .12s; }
    .tx-note-input::placeholder { color: #b0a570; font-weight: 600; }
    .tx-note-input:focus { border-style: solid; border-color: #b8954a; background: #fff; box-shadow: 0 0 0 3px rgba(184,149,74,0.15); }
    .tx-note-input.has-note { border-style: solid; border-color: #e6b93f; background: #fff5d6; color: #7a5712; font-weight: 700; box-shadow: 0 1px 4px rgba(214,170,50,0.25); }
    .tx-note-input::placeholder { color: #c4bfb6; }

    /* 자유 메모 박스 — 오른쪽 끝에 고정되어 스크롤을 따라다니는 큰 창 */
    .tx-memo {
      display: flex; flex-direction: column; margin-top: 20px;
      background: #fffdf7; border: 1px solid #ece4cf; border-radius: 14px;
      box-shadow: 0 6px 20px rgba(120,100,50,0.08); padding: 16px 16px 12px;
    }
    /* 넓은 화면: 오른쪽 빈 공간에 고정(스크롤 따라다님) */
    @media (min-width: 1200px) {
      .tx-memo {
        position: fixed; top: 118px; bottom: auto; right: 24px; width: 312px; left: auto;
        margin-top: 0;
      }
    }
    .tx-memo-head { font-size: 14px; font-weight: 700; color: #8a6a1e; margin-bottom: 10px; display: flex; align-items: center; gap: 6px; flex: none; }
    .tx-memo-head span { font-size: 11px; font-weight: 600; color: #b3a98e; background: #f5efdd; padding: 2px 8px; border-radius: 999px; }
    .tx-memo-area {
      width: 100%; height: 160px; resize: vertical; box-sizing: border-box;
      font-size: 14px; line-height: 1.6; color: #3a3530; font-family: inherit;
      border: 1px solid #ece4cf; border-radius: 9px; padding: 12px 13px;
      background: #fff; outline: none;
    }
    /* 오른쪽 고정 모드: 세로 길이를 적당히(너무 길지 않게) */
    @media (min-width: 1200px) { .tx-memo-area { flex: none; height: 180px; resize: vertical; } }
    .tx-memo-area:focus { border-color: #d8b860; }
    .tx-memo-area::placeholder { color: #c8c0ad; }
    .tx-memo-foot { display: flex; align-items: center; gap: 10px; margin-top: 10px; flex: none; }
    .tx-memo-state { font-size: 11.5px; color: #bdb499; margin-left: auto; text-align: right; }
    .tx-memo-state.dirty { color: #c0504a; font-weight: 600; }
    .tx-memo-state.ok { color: #1f9d57; font-weight: 600; }
    .tx-memo-save {
      flex: none; background: #b8954a; border: none; color: #fff;
      font-size: 13px; font-weight: 700; padding: 9px 22px; border-radius: 8px;
      cursor: pointer; font-family: inherit; transition: background .12s;
    }
    .tx-memo-save:hover { background: #a07f38; }
    .tx-memo-save:disabled { background: #ddd6c5; cursor: default; }

    /* 자유 메모 박스 — 전체 폭, 보드 하단 (고정 아님) */
    .tx-memo-bottom {
      display: flex; flex-direction: column; margin-top: 24px;
      background: #fffdf7; border: 1px solid #ece4cf; border-radius: 14px;
      box-shadow: 0 6px 20px rgba(120,100,50,0.08); padding: 16px 16px 12px;
    }

    /* ───── 퇴직금 계산기 (떠있는 버튼 + 팝업) ───── */
    .sev-fab {
      position: fixed; right: 24px; bottom: 24px; z-index: 50;
      display: flex; align-items: center; gap: 8px;
      background: linear-gradient(135deg, #cdaa5d, #b8954a); color: #fff;
      border: none; border-radius: 999px; padding: 12px 20px 12px 16px; cursor: pointer;
      box-shadow: 0 6px 20px rgba(184,149,74,0.45); font-family: 'Pretendard', sans-serif;
      transition: transform 0.15s, box-shadow 0.15s;
    }
    .sev-fab:hover { transform: translateY(-2px); box-shadow: 0 10px 28px rgba(184,149,74,0.55); }
    .sev-fab-ico { font-size: 22px; line-height: 1; }
    .sev-fab-txt { font-size: 12px; font-weight: 700; line-height: 1.15; text-align: left; letter-spacing: 0.02em; }

    .sev-overlay {
      position: fixed; inset: 0; z-index: 60; background: rgba(26,22,16,0.45);
      display: flex; align-items: flex-start; justify-content: center; padding: 40px 16px;
      overflow-y: auto; backdrop-filter: blur(2px);
      animation: sev-fade 0.15s ease;
    }
    @keyframes sev-fade { from { opacity: 0 } to { opacity: 1 } }
    .sev-panel {
      width: 100%; max-width: 460px; background: #faf8f3; border-radius: 18px;
      padding: 22px; box-shadow: 0 20px 60px rgba(0,0,0,0.3); margin: auto 0;
      animation: sev-pop 0.18s ease;
    }
    @keyframes sev-pop { from { transform: translateY(12px); opacity: 0 } to { transform: translateY(0); opacity: 1 } }
    .sev-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 16px; }
    .sev-head-ico { font-size: 26px; margin-bottom: 6px; }
    .sev-head-title { font-size: 19px; font-weight: 700; color: #1a1a1a; margin: 0 0 4px; }
    .sev-head-sub { font-size: 12px; color: #999; margin: 0; line-height: 1.5; }
    .sev-close { background: #fff; border: 1px solid #e0ddd6; color: #888; font-size: 15px; cursor: pointer; width: 32px; height: 32px; border-radius: 9px; flex: none; }
    .sev-close:hover { border-color: #1a1a1a; color: #1a1a1a; }

    /* ───── 퇴직금 폼/결과 (팝업 내부) ───── */
    .sv-form { background: #fff; border: 1px solid #ebe9e4; border-radius: 14px; padding: 18px 20px; display: grid; grid-template-columns: 1fr 1fr; gap: 12px 14px; }
    .sv-field { display: flex; flex-direction: column; gap: 5px; }
    .sv-field label { font-size: 11px; font-weight: 600; color: #999; letter-spacing: 0.04em; }
    .sv-field select, .sv-field input {
      border: 1px solid #d0ccc5; border-radius: 8px; padding: 10px 12px; font-size: 13px;
      font-family: 'Pretendard', 'DM Sans', sans-serif; color: #1a1a1a; background: #fff; outline: none;
    }
    .sv-field select:focus, .sv-field input:focus { border-color: #b8954a; }
    .sv-field select:disabled { background: #f5f4f1; color: #bbb; }
    .sv-calc {
      grid-column: 1 / -1; margin-top: 4px; background: #b8954a; border: none; color: #fff;
      border-radius: 9px; padding: 13px; font-size: 14px; font-weight: 700; cursor: pointer;
      font-family: 'Pretendard', sans-serif; letter-spacing: 0.03em;
    }
    .sv-calc:hover { background: #a07f3a; }
    .sv-calc:disabled { background: #cfc7b5; cursor: default; }

    .sv-note { font-size: 11.5px; color: #999; line-height: 1.6; margin: 12px 4px; padding: 11px 13px; background: #faf8f3; border: 1px solid #efeadd; border-radius: 9px; }
    .sv-note b { color: #b06a1a; }

    .sv-result { background: #fff; border: 1px solid #ebe9e4; border-radius: 14px; padding: 20px; margin-top: 6px; }
    .sv-warn { font-size: 12px; color: #c0392b; background: #fdecea; border: 1px solid #f5c6c0; border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; line-height: 1.5; }
    .sv-big { text-align: center; padding: 8px 0 18px; border-bottom: 1px solid #f0ede8; margin-bottom: 14px; }
    .sv-big-k { font-size: 12px; letter-spacing: 0.1em; color: #999; margin-bottom: 6px; }
    .sv-big-v { font-size: 34px; font-weight: 700; color: #b8954a; letter-spacing: -0.01em; }
    .sv-big-v small { font-size: 15px; font-weight: 500; color: #c9b78c; margin-left: 4px; }
    .sv-rows { display: flex; flex-direction: column; gap: 1px; background: #f0ede8; border-radius: 10px; overflow: hidden; }
    .sv-r { display: flex; justify-content: space-between; align-items: center; background: #fff; padding: 11px 14px; }
    .sv-r span { font-size: 12.5px; color: #777; }
    .sv-r b { font-size: 14px; font-weight: 700; color: #1a1a1a; }
    .sv-formula { font-size: 11.5px; color: #aaa; text-align: center; margin: 12px 0; font-family: 'DM Sans', monospace; }
    .sv-used { border-top: 1px solid #f0ede8; padding-top: 14px; }
    .sv-used-h { font-size: 11px; font-weight: 600; color: #999; letter-spacing: 0.04em; margin-bottom: 8px; }
    .sv-used-r { display: flex; justify-content: space-between; padding: 6px 2px; font-size: 12.5px; }
    .sv-used-r span { color: #777; }
    .sv-used-r b { color: #1a1a1a; font-weight: 600; }

    @media (max-width: 560px) { .sv-form { grid-template-columns: 1fr; } }

    @media (max-width: 720px) {
      .tx-stats { grid-template-columns: 1fr 1fr; }
    }
    @media (max-width: 560px) {
      .tx-row { flex-wrap: wrap; }
      .tx-acct-wrap { order: 3; width: 100%; flex-basis: 100%; }
      .tx-note { order: 4; width: 100%; flex-basis: 100%; }
      .tx-name-wrap { width: auto; flex: 1; }
    }

    @media (max-width: 560px) {
      .md-breakdown { grid-template-columns: 1fr; }
      .md-summary-row { grid-template-columns: 1fr; }
      .md-cur-bd { grid-template-columns: 1fr; }
    }
  `

  const isAll = branch === ALL
  const isMulti = branch === ALL || branch === THECOMMA   // 여러 지점 묶음 보기(통합 대시보드 레이아웃)

  // 직원을 위, 알바를 아래로 정렬 (그 안에서는 이름순)
  const empRank = r => (r.emp_type === '직원' ? 0 : 1)
  const sortByType = (a, b) => empRank(a) - empRank(b) || String(a.emp_name).localeCompare(String(b.emp_name), 'ko')
  const sortedRecords = [...payRecords].sort(sortByType)   // 표=합계 일치: 기록용(_recordOnly) 제외
  const recordOnlyRecs = records.filter(isRecordOnly)      // 집계에서 빠진 '기록용' 명단(안내용)
  // 이체 유닛도 직원 포함 유닛을 위로
  const unitRank = u => (u.recs.some(r => r.emp_type === '직원') ? 0 : 1)

  return (
    <>
      <style dangerouslySetInnerHTML={{ __html: css }} />
      <div className={`md-wrap ${view === 'transfer' ? 'tx-mode tx-board' : 'sm-wide'}`}>

        {onBack && <button className="md-back" onClick={onBack}>← 지점 선택으로</button>}

        {/* 헤더 */}
        <div className="md-header">
          <div className="md-brand">THE COMMA' LOUNGE</div>
          <div className="md-title-row">
            <h1 className="md-title">{isAll ? '전 지점' : branch} <span>급여 관리 현황</span></h1>
            <button className="md-pw-toggle" onClick={() => setShowPw(v => !v)}>
              🔑 지점 비밀번호 {showPw ? '숨기기 ▲' : '보기 ▼'}
            </button>
          </div>
          {showPw && (
            <div className="md-pw-body">
              <div className="md-pw-note">급여 페이지 로그인 비밀번호입니다. 이 화면은 관리자(마스터 비밀번호)만 볼 수 있어요.</div>
              <div className="md-pw-grid">
                {BRANCH_LIST.map(b => (
                  <div key={b.id} className="md-pw-item">
                    <span className="md-pw-name">{b.name}</span>
                    <code className="md-pw-code">{b.password}</code>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 필터 */}
        <div className="md-filter">
          <select className="md-select" value={branch} onChange={e => setBranch(e.target.value)}>
            <option value={ALL}>{ALL}</option>
            <option value={THECOMMA}>☕ {THECOMMA} (한잎·시흥 제외)</option>
            {/* 사업자(법인)별로 묶어 어느 지점이 어느 법인인지 드러나게 */}
            {CORP_ORDER.map(cid => {
              const list = BRANCHES.filter(b => (CORP_OF_BRANCH[b] || 'etc') === cid)
              if (list.length === 0) return null
              return (
                <optgroup key={cid} label={CORPS[cid].short || '기타 사업장'}>
                  {list.map(b => <option key={b} value={b}>{b}</option>)}
                </optgroup>
              )
            })}
          </select>
          <select className="md-select" value={year} onChange={e => setYear(Number(e.target.value))}>
            {[2024, 2025, 2026, 2027].map(y => <option key={y} value={y}>{y}년</option>)}
          </select>
          <select className="md-select" value={month} onChange={e => setMonth(Number(e.target.value))}>
            {Array.from({ length: 12 }, (_, i) => i + 1).map(m => <option key={m} value={m}>{m}월</option>)}
          </select>
          <button className="md-refresh" onClick={load}>🔄</button>
          <button className="md-refresh" onClick={toggleTrash} title="삭제된 기록 되살리기">🗑 휴지통</button>
        </div>

        {showTrash && (
          <div style={{ border: '1px solid #e2ded5', borderRadius: 12, background: '#fffdf8', padding: '14px 16px', marginBottom: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <b style={{ fontSize: 15 }}>🗑 휴지통</b>
              <span style={{ fontSize: 12, color: '#999' }}>삭제된 기록 · 되살리기 가능</span>
              <button className="md-refresh" style={{ marginLeft: 'auto' }} onClick={loadTrash}>새로고침</button>
              <button className="md-refresh" onClick={() => setShowTrash(false)}>닫기</button>
            </div>
            {trashLoading ? <p style={{ color: '#999', fontSize: 13 }}>불러오는 중…</p>
              : trash.length === 0 ? <p style={{ color: '#999', fontSize: 13, margin: '6px 0' }}>휴지통이 비어 있어요.</p>
              : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {trash.map(r => (
                    <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, padding: '7px 10px', background: '#fff', border: '1px solid #eee', borderRadius: 8 }}>
                      <b>{r.emp_name}</b>
                      <span style={{ color: '#888' }}>{r.branch} · {r.year}년 {r.month}월 · {r.emp_type}</span>
                      <span style={{ color: '#aaa', fontVariantNumeric: 'tabular-nums' }}>{fmt(r.grand_total)}원</span>
                      <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                        <button onClick={() => restoreRecord(r)} style={{ fontSize: 12, fontWeight: 700, color: '#fff', background: '#2f7d54', border: 'none', borderRadius: 6, padding: '5px 12px', cursor: 'pointer' }}>되살리기</button>
                        <button onClick={() => purgeRecord(r)} style={{ fontSize: 12, color: '#c0392b', background: '#fff', border: '1px solid #eecfca', borderRadius: 6, padding: '5px 10px', cursor: 'pointer' }}>완전삭제</button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
          </div>
        )}

        {/* 보기 전환 탭: 이체 처리 / 인건비 요약 (이체 처리가 먼저) */}
        <div className="md-tabs">
          <button className={`md-tab ${view === 'transfer' ? 'on' : ''}`} onClick={() => setView('transfer')}>💸 이체 처리</button>
          <button className={`md-tab ${view === 'summary' ? 'on' : ''}`} onClick={() => setView('summary')}>📊 인건비 요약</button>
          <button className={`md-tab ${view === 'monthly' ? 'on' : ''}`} onClick={() => setView('monthly')}>📅 지점별 월별</button>
        </div>

        {loading ? (
          <p className="md-loading">LOADING...</p>
        ) : view === 'transfer' ? (
          /* ───────── 이체 처리 화면 ───────── */
          (() => {
            // 지점별 → 같은 계좌끼리 묶은 '이체 단위(유닛)' 생성
            const groups = branchesFor(branch)
              .map(b => ({ branch: b, units: unitsForBranch(b).filter(matchPayDay) }))
              .filter(g => g.units.length > 0)
            const allUnits = groups.flatMap(g => g.units)
            // 지급일 탭에 보여줄 건수·금액 (필터와 무관하게 전체 기준으로 센다)
            const everyUnit = branchesFor(branch).flatMap(b => unitsForBranch(b))
            const staffUnits = everyUnit.filter(u => !isPay15(u))
            const albaUnits  = everyUnit.filter(u => isPay15(u))
            const sumUnits = us => us.reduce((s, u) => s + unitAmt(u), 0)
            const doneUnits = allUnits.filter(u => unitStatus(u) === '이체완료')
            const doneCount = doneUnits.length
            const doneAmt = doneUnits.reduce((s, u) => s + unitAmt(u), 0)
            const totalAmt = allUnits.reduce((s, u) => s + unitAmt(u), 0)
            const remainAmt = totalAmt - doneAmt
            const totalUnits = allUnits.length

            // 상태별 건수 (필터 칩에 표시)
            const statusCounts = STATUS_ORDER.reduce((acc, s) => {
              acc[s] = allUnits.filter(u => unitStatus(u) === s).length
              return acc
            }, {})
            const matchFilter = u => statusFilter === 'all' || unitStatus(u) === statusFilter

            return (
              <>
                {/* 지점명을 눌러 들어온 경우 되돌아가는 길 */}
                {branch !== ALL && (
                  <button className="md-back-inline" onClick={() => setBranch(ALL)}>← 전 지점으로</button>
                )}

                {/* 지급일 구분 — 매니저·직원 10일 / 알바 15일 */}
                <div className="payday-tabs">
                  {[
                    { k: 'all',   t: '전체',            n: everyUnit.length,  amt: sumUnits(everyUnit) },
                    { k: 'staff', t: '10일 지급', n: staffUnits.length, amt: sumUnits(staffUnits) },
                    { k: 'alba',  t: '15일 지급', n: albaUnits.length,  amt: sumUnits(albaUnits) },
                  ].map(x => (
                    <button
                      key={x.k}
                      className={`payday-tab${payDay === x.k ? ' on' : ''}${x.k === 'alba' ? ' alba' : x.k === 'staff' ? ' staff' : ''}`}
                      onClick={() => setPayDay(x.k)}
                    >
                      <span className="pd-t">{x.t}</span>
                      <span className="pd-n">{x.n}건 · {fmt(x.amt)}원</span>
                    </button>
                  ))}
                </div>

                {/* 진행 요약 — 총 이체 필요액 → 완료 금액 (색은 차분하게) */}
                <div className="tx-stats">
                  <div className="tx-stat">
                    <div className="tx-stat-k">총 이체 필요액</div>
                    <div className="tx-stat-v">{fmt(totalAmt)}<small>원</small></div>
                  </div>
                  <div className="tx-stat">
                    <div className="tx-stat-k">완료 금액</div>
                    <div className="tx-stat-v done">{fmt(doneAmt)}<small>원</small></div>
                  </div>
                </div>

                {/* 지점별 합계를 맨 위에 — 들어오자마자 지점 총액이 보이게 */}
                {renderBranchTotalTable()}

                {/* 세금·보험 요약 — 지금 보고 있는 범위(지점 필터)의 세전 인건비·4대보험·원천세 */}
                <div className="tx-stats tx-stats-3">
                  <div className="tx-stat">
                    <div className="tx-stat-k">세전 인건비{branch === ALL ? ' (전 지점)' : branch === THECOMMA ? ' (더콤마)' : ` (${branch})`}</div>
                    <div className="tx-stat-v sm">{fmt(grandAll)}<small>원</small></div>
                  </div>
                  <div className="tx-stat">
                    <div className="tx-stat-k">4대보험 <em style={{ fontStyle: 'normal', color: '#bbb' }}>직원 부담분</em></div>
                    <div className="tx-stat-v sm">{fmt(majorAll)}<small>원</small></div>
                  </div>
                  <div className="tx-stat">
                    <div className="tx-stat-k">원천세 <em style={{ fontStyle: 'normal', color: '#bbb' }}>소득세+지방세 · 알바 3.3%</em></div>
                    <div className="tx-stat-v sm">{fmt(withholdAll)}<small>원</small></div>
                  </div>
                </div>

                {/* 회사가 실제로 더 부담하는 돈 — 4대보험 사업주 부담분 (급여와 별개로 나가는 비용) */}
                <div className="tx-stats tx-stats-2co">
                  <div className="tx-stat co">
                    <div className="tx-stat-k">4대보험 <b style={{ color: '#a8763a' }}>회사 부담분</b> <em style={{ fontStyle: 'normal', color: '#bbb' }}>산재 1.0% 포함</em></div>
                    <div className="tx-stat-v sm">{fmt(majorCoAll)}<small>원</small></div>
                  </div>
                  <div className="tx-stat co">
                    <div className="tx-stat-k">총 인건비 <em style={{ fontStyle: 'normal', color: '#bbb' }}>세전 인건비 + 회사 부담분</em></div>
                    <div className="tx-stat-v sm">{fmt(grandAll + majorCoAll)}<small>원</small></div>
                  </div>
                </div>

                {renderCorpPayTable()}

                {/* 색상 안내 + (이체 진행) + 엑셀 다운로드 */}
                <div className="tx-board-bar">
                  <span className="tx-legend">
                    <span className="tx-lg st-확정">확정</span>
                    <span className="tx-lg st-이체완료">이체완료</span>
                  </span>
                  <span className="tx-progress">
                    이체 진행 <b>{doneCount}</b>/{totalUnits}건
                    <span className="tx-progress-bar"><span className="tx-progress-fill" style={{ width: `${totalUnits ? Math.round(doneCount / totalUnits * 100) : 0}%` }} /></span>
                  </span>
                  <span className="tx-xlsx-group">
                    <span className="tx-xlsx-hint">이체용 엑셀 ↓</span>
                  </span>
                </div>

                {/* ── 이체용 엑셀 ── 법인이 다르면 이체도 따로 돌리므로 사업자별로 파일을 나눈다 */}
                <div className="tax-dl">
                  <div className="tax-dl-head">
                    <span className="tax-dl-title">💸 이체용 엑셀</span>
                    <span className="tax-dl-hint">사업자별로 따로 받습니다 · 근로소득 10일 / 사업소득 3.3% 15일 (구복만두는 전원 15일)</span>
                  </div>
                  {byCorpSummary.map(c => (
                    <div key={c.cid} className="tax-dl-row">
                      <span className="tax-dl-corp">{c.corp.short || '기타 사업장'}</span>
                      <button className="tx-xlsx staff" onClick={() => downloadTransferXlsx('staff', c.cid)}
                        title="10일에 지급하는 사람(직원)만">⬇ 10일 지급</button>
                      <button className="tx-xlsx alba" onClick={() => downloadTransferXlsx('alba', c.cid)}
                        title="15일에 지급하는 사람(알바 + 구복만두 전원)만">⬇ 15일 지급</button>
                      <button className="tx-xlsx all" onClick={() => downloadTransferXlsx('all', c.cid)}
                        title="지금 화면에 보이는 그대로">⬇ 전체</button>
                    </div>
                  ))}
                </div>

                {/* ── 근무표 ── 고른 사람만, 한 사람 한 페이지로 한 파일에 */}
                <div className="tax-dl">
                  <div className="tax-dl-head">
                    <span className="tax-dl-title">🗓 근무표 (근무기록 확인서)</span>
                    <span className="tax-dl-hint">한 사람이 한 페이지 · 고르지 않으면 그 사업자 전원</span>
                    <button className="wc-toggle" onClick={() => setWcOpen(v => !v)}>
                      {wcOpen ? '인원 접기 ▲' : '인원 고르기 ▼'}
                    </button>
                    {Object.values(wcPicked).some(Boolean) && (
                      <button className="wc-toggle" onClick={() => setWcPicked({})}>선택 해제</button>
                    )}
                  </div>
                  {wcOpen && byCorpSummary.map(c => (
                    <div key={c.cid} className="wc-pick">
                      {c.branches.map(b => {
                        const people = records
                          .filter(r => !isRecordOnly(r) && !noWorkCal(r) && r.branch === b.branch && corpIdOfRecord(r) === c.cid)
                          .sort((x, y) => x.emp_name.localeCompare(y.emp_name, 'ko'))
                        if (people.length === 0) return null
                        const allOn = people.every(r => wcPicked[r.id])
                        return (
                          <div key={b.branch} className="wc-branch">
                            <button className="wc-all" onClick={() => setWcPicked(prev => {
                              const nx = { ...prev }
                              people.forEach(r => { if (allOn) delete nx[r.id]; else nx[r.id] = true })
                              return nx
                            })}>{allOn ? '☑' : '☐'} {b.branch}</button>
                            {people.map(r => (
                              <label key={r.id} className={`wc-chip${wcPicked[r.id] ? ' on' : ''}`}>
                                <input type="checkbox" checked={!!wcPicked[r.id]}
                                  onChange={e => setWcPicked(prev => {
                                    const nx = { ...prev }
                                    if (e.target.checked) nx[r.id] = true; else delete nx[r.id]
                                    return nx
                                  })} />
                                {r.emp_name}
                              </label>
                            ))}
                          </div>
                        )
                      })}
                    </div>
                  ))}
                  {byCorpSummary.map(c => {
                    const picked = records.filter(r => !isRecordOnly(r) && corpIdOfRecord(r) === c.cid && wcPicked[r.id]).length
                    const wcCount = records.filter(r => !isRecordOnly(r) && !noWorkCal(r) && corpIdOfRecord(r) === c.cid && branchesFor(branch).includes(r.branch)).length
                    return (
                      <div key={c.cid} className="tax-dl-row">
                        <span className="tax-dl-corp">{c.corp.short || '기타 사업장'}</span>
                        <button className="tx-xlsx wc" onClick={() => printWorkCalendars(c.cid)}>
                          🗓 {c.corp.label || '기타'}_{month}월_근무표 ({picked > 0 ? `고른 ${picked}명` : `전원 ${wcCount}명`})
                        </button>
                      </div>
                    )
                  })}
                </div>

                {/* ── 세무사 제출용 ── 법인마다, 대장마다, 공제 포함 여부마다 파일을 따로 받는다 */}
                <div className="tax-dl">
                  <div className="tax-dl-head">
                    <span className="tax-dl-title">📄 제출용</span>
                    <label className="tax-dl-chk">
                      <input type="checkbox" checked={taxWithDeduct} onChange={e => setTaxWithDeduct(e.target.checked)} />
                      공제·차인지급액 포함
                      <span className="tax-dl-hint">{taxWithDeduct ? '(공제 칸에 숫자까지 채움)' : '(공제 칸은 틀만 두고 비움)'}</span>
                    </label>
                  </div>
                  {byCorpSummary.map(c => (
                    <div key={c.cid} className="tax-dl-row">
                      <span className="tax-dl-corp">{c.corp.short || '기타 사업장'}</span>
                      <button className="tx-xlsx tax" onClick={() => downloadTaxLedgerXlsx('staff', c.cid, taxWithDeduct)}
                        title={`${c.corp.short || '기타'} 급여대장 — 직원(근로소득)만`}>
                        급여대장 (직원 {c.ledgerStaff}명)</button>
                      <button className="tx-xlsx tax2" onClick={() => downloadTaxLedgerXlsx('alba', c.cid, taxWithDeduct)}
                        title={`${c.corp.short || '기타'} 사업소득지급대장 — 알바(3.3%)만`}>
                        사업소득대장 ({c.ledgerAlba}명)</button>
                    </div>
                  ))}
                </div>
                <div className="tx-board-note">칸을 누르면 확정 ↔ 이체완료가 바뀝니다 · 지점 제목 옆 버튼으로 지점 전체를 한 번에 이체완료 · 계좌를 누르면 복사 · pt = 알바 · 지급일은 공제 방식 기준(4대보험 10일 / 3.3% 15일) · 구복만두는 전원 15일</div>

                {txUnavailable && (
                  <div className="tx-warn">⚠ 이체 상태가 저장되지 않습니다. Supabase 에 <b>transfer_status</b> 컬럼을 추가해 주세요.</div>
                )}
                {noteUnavailable && (
                  <div className="tx-warn">ℹ 비고는 이 컴퓨터에는 저장되지만, 다른 기기와 공유되지 않습니다. 공유하려면 Supabase 에 <b>transfer_note</b> 컬럼을 추가해 주세요.</div>
                )}

                {/* ── 전 지점을 한 페이지에 압축한 보드(스프레드시트 스타일) ── */}
                {(() => {
                  const boardGroups = branchesFor(branch)
                    .map(b => ({ branch: b, units: unitsForBranch(b) }))
                    .filter(g => g.units.length > 0)
                  if (boardGroups.length === 0) {
                    return <p className="md-empty">해당 월의 데이터가 없습니다.</p>
                  }
                  // 사업자(법인)별로 묶어서 — 법인이 다르면 급여대장·신고가 따로 나간다.
                  //   지점이 아니라 '사람' 기준으로 가른다. 같은 지점에서 일해도 소속 법인이
                  //   다른 사람이 있어서(안양일번가점 도주완 → 마흐트) 지점으로 가르면
                  //   보드 합계와 세무사 대장·이체 엑셀의 법인 구분이 어긋난다.
                  const byCorp = CORP_ORDER
                    .map(cid => ({
                      cid,
                      gs: boardGroups
                        .map(g => ({ branch: g.branch, units: g.units.filter(u => corpIdOfRecord(u.recs[0]) === cid) }))
                        .filter(g => g.units.length > 0),
                    }))
                    .filter(x => x.gs.length > 0)
                  return (
                  <div>
                  {byCorp.map(({ cid, gs }) => {
                    const corpTotal = gs.reduce((s, g) => s + g.units.reduce((t, u) => t + unitAmt(u), 0), 0)
                    const corpCount = gs.reduce((s, g) => s + g.units.length, 0)
                    return (
                    <div key={cid} className="bd-corp">
                      {/* 법인이 하나뿐이어도 띄운다 — 어느 사업자 급여인지 늘 보이게 */}
                      <div className="bd-corp-head">
                        <span className="bd-corp-name">{CORPS[cid].short || '기타 사업장'}</span>
                        <span className="bd-corp-sub">{gs.length}개 지점 · {corpCount}건</span>
                        <span className="bd-corp-amt">{corpTotal.toLocaleString()}원</span>
                      </div>
                  <div className="bd-grid">
                    {gs.map(g => {
                        const sorted = [...g.units].sort((a, b) => unitRank(a) - unitRank(b) || unitNames(a).localeCompare(unitNames(b), 'ko'))
                        const gTotal = g.units.reduce((s, u) => s + unitAmt(u), 0)
                        const gDone = g.units.filter(u => unitStatus(u) === '이체완료').length
                        return (
                          <div key={g.branch} className="bd-card">
                            <div className="bd-head">
                              {/* 지점명을 누르면 그 지점만 보기로 이동 (전 지점 보기일 때만) */}
                              {branch === g.branch ? (
                                <span className="bd-bname">{g.branch}</span>
                              ) : (
                                <span
                                  className="bd-bname bd-bname-link"
                                  onClick={() => { setBranch(g.branch); if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' }) }}
                                  title={`${g.branch}만 보기`}
                                >{g.branch} <span className="bd-bname-arrow">›</span></span>
                              )}
                              <span className="bd-bcount">{gDone}/{g.units.length}건</span>
                              {(() => {
                                // 같은 지점에 다른 법인 사람이 있으면 지점 전체 금액도 같이 보여준다
                                const all = boardGroups.find(x => x.branch === g.branch)
                                if (!all || all.units.length === g.units.length) return null
                                return <span className="bd-bcount" title="법인 상관없이 이 지점 전체 이체액">지점 전체 {fmt(all.units.reduce((s, u) => s + unitAmt(u), 0))}원</span>
                              })()}
                              {gDone < g.units.length ? (
                                <button
                                  className="bd-allbtn"
                                  onClick={() => { if (confirm(`${g.branch} 전체 ${g.units.length}건을 모두 '이체완료'로 바꿀까요?`)) setUnitsStatus(g.units, '이체완료') }}
                                  title="이 지점 전체를 한 번에 이체완료"
                                >전체 이체완료</button>
                              ) : (
                                <button
                                  className="bd-allbtn done"
                                  onClick={() => { if (confirm(`${g.branch} 전체를 '확정'(이체 전)으로 되돌릴까요?`)) setUnitsStatus(g.units, '확정') }}
                                  title="이 지점 전체를 확정으로 되돌리기"
                                >✓ 완료 · 되돌리기</button>
                              )}
                            </div>
                            <div className="bd-rows">
                              {sorted.map(u => {
                                const st = unitStatus(u)
                                const a = splitAcct(u.account)
                                return (
                                  <div
                                    key={u.key}
                                    className={`bd-row st-${st}`}
                                    onClick={() => cycleUnitStatus(u)}
                                    title="누르면 확정 ↔ 이체완료가 바뀝니다"
                                  >
                                    <span className={`bd-pt ${unitIsAlba(u) ? 'alba' : 'staff'}`}>{unitIsAlba(u) ? 'pt' : '직원'}</span>
                                    {/* 이름을 누르면 그 사람의 근무 달력으로 이동 (행 클릭=상태변경과 겹치지 않게 stopPropagation) */}
                                    {onOpenEmployee && u.recs[0] ? (
                                      <span
                                        className="bd-name bd-name-link"
                                        onClick={e => { e.stopPropagation(); const r0 = u.recs[0]; onOpenEmployee(r0.branch, r0.emp_name, r0.year, r0.month) }}
                                        title={`${unitNames(u)} 근무 달력 열기`}
                                      >{unitNames(u)}{unitAdminOnly(u) && <span className="bd-ao" title="지점 화면 명단에는 안 뜨고 여기에만 나옵니다">관리자만</span>}</span>
                                    ) : (
                                      <span className="bd-name">{unitNames(u)}{unitAdminOnly(u) && <span className="bd-ao">관리자만</span>}</span>
                                    )}
                                    <span className="bd-amt">{fmt(unitAmt(u))}</span>
                                    <span className="bd-bank">{a.bank}</span>
                                    <span
                                      className={`bd-acct ${u.account ? '' : 'empty'}`}
                                      onClick={e => { e.stopPropagation(); if (u.account) copyAcct(u) }}
                                      title={u.account ? '누르면 계좌가 복사됩니다' : ''}
                                    >
                                      {copiedId === u.key ? '복사됨 ✓' : (a.num || '계좌 미입력')}
                                    </span>
                                  </div>
                                )
                              })}
                            </div>
                            <div className="bd-total"><span className="bd-total-k">합계</span><span className="bd-total-v">{fmt(gTotal)}원</span></div>
                          </div>
                        )
                      })}
                  </div>
                    </div>
                    )
                  })}
                  </div>
                  )
                })()}

                {/* 자유 메모 (전체 폭, 하단) */}
                <aside className="tx-memo-bottom">
                  <div className="tx-memo-head">📝 메모 <span>{year}년 {month}월</span></div>
                  <textarea
                    className="tx-memo-area"
                    value={txMemo}
                    onChange={e => changeTxMemo(e.target.value)}
                    onBlur={saveTxMemo}
                    placeholder="이체 관련 메모를 자유롭게 적어두세요.&#10;(예: 퇴직금 별도 처리, 보류 사유 등)"
                  />
                  <div className="tx-memo-foot">
                    <button className="tx-memo-save" onClick={saveTxMemo} disabled={!memoDirty}>저장</button>
                    <span className={`tx-memo-state ${memoSaved ? 'ok' : memoDirty ? 'dirty' : ''}`}>
                      {memoSaved ? '저장됨 ✓' : memoDirty ? '저장 안 됨 (저장 버튼을 눌러주세요)'
                        : memoShareOff ? '이 컴퓨터에만 저장됨 (공유하려면 설정 필요)' : '모든 컴퓨터에 공유됩니다'}
                    </span>
                  </div>
                </aside>
              </>
            )
          })()
        ) : view === 'monthly' ? (
          /* ───────── 지점별 월별 인건비 (한 페이지 피벗) ───────── */
          (() => {
            if (yearLoading) return <p className="md-loading">LOADING...</p>
            const recs = yearRecords.filter(r => !isRecordOnly(r))
            if (recs.length === 0) return <p className="md-empty">{year}년 데이터가 없습니다.</p>
            const grossAmt = (r) => fixGrand(r) + recMeal(r) + (Number(r.severance_pay) || 0)
            const val = (r) => pivotMetric === 'gross' ? grossAmt(r) : transferAmt(r)
            const months = Array.from({ length: 12 }, (_, i) => i + 1).filter(m => recs.some(r => r.month === m))
            const brs = branchesFor(branch).filter(b => recs.some(r => r.branch === b))
            const cell = (b, m) => recs.filter(r => r.branch === b && r.month === m).reduce((s, r) => s + val(r), 0)
            const rowTotal = (b) => months.reduce((s, m) => s + cell(b, m), 0)
            const colTotal = (m) => brs.reduce((s, b) => s + cell(b, m), 0)
            const grand = brs.reduce((s, b) => s + rowTotal(b), 0)
            const tcBrs = THECOMMA_BRANCH_NAMES.filter(b => brs.includes(b))
            const showThecomma = branch === ALL && tcBrs.length > 0
            const cS = { padding: '7px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', borderBottom: '1px solid #ececec', whiteSpace: 'nowrap' }
            const hS = { ...cS, textAlign: 'center', color: '#8a8170', fontWeight: 700, background: '#f3efe6', borderBottom: '1px solid #d8d3c8' }
            const nS = { ...cS, textAlign: 'left', fontWeight: 600, color: '#1a1a1a', position: 'sticky', left: 0, background: '#fff' }
            return (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '2px 0 12px', flexWrap: 'wrap' }}>
                  <div style={{ fontSize: 18, fontWeight: 800 }}>{year}년 지점별 월별 인건비{branch === THECOMMA ? ' (더콤마)' : branch !== ALL ? ` (${branch})` : ''}</div>
                  <div className="emp-type-tabs" style={{ display: 'inline-flex', flex: 'none', marginLeft: 'auto' }}>
                    {[{ v: 'net', t: '실지급(이체)' }, { v: 'gross', t: '세전 지급액' }].map(({ v, t }) => (
                      <button key={v} className={`emp-type-tab${pivotMetric === v ? ' active' : ''}`} style={{ padding: '5px 12px', fontSize: 12 }} onClick={() => setPivotMetric(v)}>{t}</button>
                    ))}
                  </div>
                </div>
                <div style={{ overflowX: 'auto', border: '1px solid #e2ded5', borderRadius: 12, background: '#fff' }}>
                  <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13, minWidth: 640 }}>
                    <thead>
                      <tr>
                        <th style={{ ...hS, textAlign: 'left', position: 'sticky', left: 0, zIndex: 2 }}>지점</th>
                        {months.map(m => <th key={m} style={hS}>{m}월</th>)}
                        <th style={{ ...hS, background: '#ece7da' }}>연간 합계</th>
                      </tr>
                    </thead>
                    <tbody>
                      {brs.map(b => (
                        <tr key={b}>
                          <td style={nS}>{b}</td>
                          {months.map(m => <td key={m} style={cS}>{cell(b, m) ? fmt(cell(b, m)) : '·'}</td>)}
                          <td style={{ ...cS, fontWeight: 800, background: '#faf8f3' }}>{fmt(rowTotal(b))}</td>
                        </tr>
                      ))}
                      {showThecomma && (
                        <tr>
                          <td style={{ ...nS, color: '#b07a1e', background: '#fbf3e2' }}>☕ 더콤마 소계</td>
                          {months.map(m => <td key={m} style={{ ...cS, color: '#b07a1e', background: '#fdf6ea', fontWeight: 700 }}>{fmt(tcBrs.reduce((s, b) => s + cell(b, m), 0))}</td>)}
                          <td style={{ ...cS, color: '#b07a1e', background: '#f8ecd4', fontWeight: 800 }}>{fmt(tcBrs.reduce((s, b) => s + rowTotal(b), 0))}</td>
                        </tr>
                      )}
                      <tr>
                        <td style={{ ...nS, fontWeight: 800, background: '#f3efe6' }}>합계</td>
                        {months.map(m => <td key={m} style={{ ...cS, fontWeight: 800, background: '#f3efe6' }}>{fmt(colTotal(m))}</td>)}
                        <td style={{ ...cS, fontWeight: 800, background: '#ece7da' }}>{fmt(grand)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <p className="tx-board-note" style={{ marginTop: 10 }}>
                  {pivotMetric === 'net'
                    ? '실지급(이체) 기준 — 직원 4대보험·알바 3.3% 공제 후 + 퇴직금 · 기록용 제외'
                    : '세전 지급액 기준 — 식대·퇴직금 포함(공제 전) · 기록용 제외'}
                </p>
              </>
            )
          })()
        ) : isMulti ? (
          /* ───────── 여러 지점 통합 대시보드 (전 지점 / 더콤마 전체) ───────── */
          <>
            {/* 히어로: 공제 전 금액 → (공제) → 실지급액 두 갈래로 정리 */}
            <div className="md-hero">
              <div className="md-hero-label">{year}년 {month}월 · {isAll ? '전 지점' : branch} 급여</div>
              <div className="md-money">
                <div className="md-money-card">
                  <div className="md-money-k">공제 전 금액<span>세전 인건비(월급)</span></div>
                  <div className="md-money-v">{fmt(grandAll)}<small>원</small></div>
                </div>
                <div className="md-money-mid">
                  <div className="md-money-minus">− 4대보험 {fmt(majorAll)}원</div>
                  <div className="md-money-minus">− 원천세 {fmt(withholdAll)}원</div>
                </div>
                <div className="md-money-card primary">
                  <div className="md-money-k">실지급액<span>실제 통장 출금액</span></div>
                  <div className="md-money-v gold">{fmt(netAll)}<small>원</small></div>
                </div>
              </div>
              <div className="md-split">
                <span><b className="dot staff" />직원 공제 전 {fmt(staffAll)} · 실지급 {fmt(staffNetAll)}</span>
                <span><b className="dot alba" />알바 공제 전 {fmt(albaAll)} · 실지급 {fmt(albaNetAll)}</span>
              </div>
            </div>

            {/* 보조 KPI */}
            <div className="md-kpi-mini">
              <div className="md-kpi">
                <div className="md-kpi-label">총 인원</div>
                <div className="md-kpi-val">{totalPeople}<small>명</small></div>
              </div>
              <div className="md-kpi">
                <div className="md-kpi-label">마감 진행률</div>
                <div className="md-kpi-val">{totalFinal}<small>/{totalPeople}명</small></div>
              </div>
            </div>

            {/* 사업자(법인)별 요약 — 법인이 둘 이상 섞여 있을 때만 */}
            {byCorpSummary.length > 1 && (
              <>
                <div className="md-sec-head">
                  <div className="md-sec-title">사업자(법인)별 현황</div>
                </div>
                <div className="md-corp-cards">
                  {byCorpSummary.map(c => (
                    <div key={c.cid} className="md-corp-card">
                      <div className="md-corp-card-head">
                        <span className="md-corp-card-name">{c.corp.short || '기타 사업장'}</span>
                        <span className="md-corp-card-sub">{c.branches.length}개 지점 · {c.count}명</span>
                      </div>
                      <div className="md-corp-card-br">{c.branches.map(b => b.branch).join(' · ')}</div>
                      <div className="md-corp-row"><span>세전 인건비</span><b>{fmt(c.total)}원</b></div>
                      <div className="md-corp-row minus"><span>− 4대보험</span><b>{fmt(c.major)}원</b></div>
                      <div className="md-corp-row minus"><span>− 원천세</span><b>{fmt(c.withhold)}원</b></div>
                      <div className="md-corp-row net"><span>실지급액</span><b>{fmt(c.net)}원</b></div>
                      <div className="md-corp-row sub"><span>직원 {c.staff}명 · 알바 {c.alba}명</span></div>
                    </div>
                  ))}
                </div>
              </>
            )}

            {renderCorpPayTable()}

            <div className="md-sec-head">
              <div className="md-sec-title">지점별 현황 (지점을 누르면 상세)</div>
              <button className="md-export" onClick={downloadSummary}>요약 엑셀 ↓</button>
            </div>

            {/* 지점별 비용 한눈에: 세전 인건비 · 4대보험 · 원천세 · 실지급 */}
            {(() => {
              const rows = byBranch.filter(x => x.count > 0)
              const cS = { padding: '8px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', borderBottom: '1px solid #ececec', whiteSpace: 'nowrap' }
              const hS = { ...cS, textAlign: 'center', color: '#8a8170', fontWeight: 700, background: '#f3efe6', borderBottom: '1px solid #d8d3c8' }
              const nS = { ...cS, textAlign: 'left', fontWeight: 700, color: '#1a1a1a' }
              return (
                <div style={{ overflowX: 'auto', border: '1px solid #e2ded5', borderRadius: 12, background: '#fff', marginBottom: 16 }}>
                  <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13, minWidth: 560 }}>
                    <thead>
                      <tr>
                        <th style={{ ...hS, textAlign: 'left' }}>지점</th>
                        <th style={hS}>세전 인건비</th>
                        <th style={{ ...hS, color: '#c0504a' }}>4대보험</th>
                        <th style={{ ...hS, color: '#c0504a' }}>원천세</th>
                        <th style={{ ...hS, background: '#ece7da' }}>실지급</th>
                      </tr>
                    </thead>
                    <tbody>
                      {/* 법인별로 묶고, 묶음마다 소계를 붙인다 */}
                      {byCorpSummary.map(c => (
                        <Fragment key={c.cid}>
                          {byCorpSummary.length > 1 && (
                            <tr>
                              <td colSpan={5} style={{ padding: '7px 12px', background: '#f0ece3', borderBottom: '1px solid #d8d3c8',
                                borderLeft: '4px solid #6b6357', fontWeight: 800, color: '#3f3a33', fontSize: 12.5 }}>
                                {c.corp.short || '기타 사업장'}
                              </td>
                            </tr>
                          )}
                          {c.branches.map(x => (
                            <tr key={x.branch} style={{ cursor: 'pointer' }} onClick={() => setBranch(x.branch)}>
                              <td style={nS}>{x.branch} <span style={{ fontWeight: 400, color: '#aaa', fontSize: 11 }}>({x.count})</span></td>
                              <td style={cS}>{fmt(x.total)}</td>
                              <td style={{ ...cS, color: '#c0504a' }}>{x.major ? fmt(x.major) : '·'}</td>
                              <td style={{ ...cS, color: '#c0504a' }}>{x.withhold ? fmt(x.withhold) : '·'}</td>
                              <td style={{ ...cS, fontWeight: 800, background: '#faf8f3' }}>{fmt(x.staffNet + x.albaNet)}</td>
                            </tr>
                          ))}
                          {byCorpSummary.length > 1 && (
                            <tr>
                              <td style={{ ...nS, background: '#f7f5f1', fontSize: 12 }}>{c.corp.short || '기타'} 소계</td>
                              <td style={{ ...cS, background: '#f7f5f1', fontWeight: 800 }}>{fmt(c.total)}</td>
                              <td style={{ ...cS, background: '#f7f5f1', fontWeight: 800, color: '#c0504a' }}>{c.major ? fmt(c.major) : '·'}</td>
                              <td style={{ ...cS, background: '#f7f5f1', fontWeight: 800, color: '#c0504a' }}>{c.withhold ? fmt(c.withhold) : '·'}</td>
                              <td style={{ ...cS, background: '#f0ece3', fontWeight: 800 }}>{fmt(c.net)}</td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                      {/* 법인과 상관없이 지점 전체 금액 — 한 지점에 두 법인 사람이 섞여 있어도 지점 총액을 본다 */}
                      {byCorpSummary.length > 1 && (() => {
                        const corpsOf = b => byCorpSummary.filter(c => c.branches.some(x => x.branch === b)).map(c => c.corp.short || '기타')
                        return (
                          <>
                            <tr>
                              <td colSpan={5} style={{ padding: '7px 12px', background: '#e8eef5', borderBottom: '1px solid #c9d5e3',
                                borderLeft: '4px solid #4a6a8f', fontWeight: 800, color: '#2f4560', fontSize: 12.5 }}>
                                지점별 합계 <span style={{ fontWeight: 500, fontSize: 11.5 }}>(법인 합침)</span>
                              </td>
                            </tr>
                            {byBranch.filter(x => x.count > 0).map(x => {
                              const cs = corpsOf(x.branch)
                              return (
                                <tr key={`all-${x.branch}`} style={{ cursor: 'pointer' }} onClick={() => setBranch(x.branch)}>
                                  <td style={nS}>{x.branch} <span style={{ fontWeight: 400, color: '#aaa', fontSize: 11 }}>({x.count})</span>
                                    {cs.length > 1 && <span style={{ marginLeft: 6, fontWeight: 600, fontSize: 10.5, color: '#4a6a8f', background: '#eef3f9',
                                      border: '1px solid #c9d5e3', borderRadius: 999, padding: '1px 7px' }}>{cs.join('+')}</span>}
                                  </td>
                                  <td style={cS}>{fmt(x.total)}</td>
                                  <td style={{ ...cS, color: '#c0504a' }}>{x.major ? fmt(x.major) : '·'}</td>
                                  <td style={{ ...cS, color: '#c0504a' }}>{x.withhold ? fmt(x.withhold) : '·'}</td>
                                  <td style={{ ...cS, fontWeight: 800, background: '#faf8f3' }}>{fmt(x.staffNet + x.albaNet)}</td>
                                </tr>
                              )
                            })}
                          </>
                        )
                      })()}
                      <tr>
                        <td style={{ ...nS, fontWeight: 800, background: '#f3efe6' }}>합계</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#f3efe6' }}>{fmt(grandAll)}</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#f3efe6', color: '#c0504a' }}>{fmt(majorAll)}</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#f3efe6', color: '#c0504a' }}>{fmt(withholdAll)}</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#ece7da' }}>{fmt(netAll)}</td>
                      </tr>
                    </tbody>
                  </table>
                  <div style={{ fontSize: 11, color: '#a89878', padding: '8px 12px', lineHeight: 1.5 }}>
                    4대보험 = 직원 국민연금·건강·장기요양·고용 / 원천세 = 직원 소득세+지방세 · 알바 3.3% · 과거 확정금액은 공제 내역이 없어 0으로 표시
                  </div>
                </div>
              )
            })()}

            {/* 지점별로 무엇을 볼지 전환: 월급 / 4대보험 / 원천세 */}
            <div className="md-metric-tabs">
              {Object.keys(METRICS).map(k => (
                <button
                  key={k}
                  className={`md-metric-tab ${branchMetric === k ? 'on' : ''}`}
                  onClick={() => setBranchMetric(k)}
                >
                  {METRICS[k].label}
                </button>
              ))}
              <div className="md-metric-sum">
                전 지점 {metric.label} 합계 <b>{fmt(metric.all)}원</b>
                {metric.note && <em>· {metric.note}</em>}
              </div>
            </div>

            {byBranch.map(x => (
              <div key={x.branch} className={`md-branch-row ${x.count === 0 ? 'empty' : ''}`}
                   onClick={() => setBranch(x.branch)}>
                <div className="md-br-main">
                  <div className="md-br-name">{x.branch}</div>
                  <div className="md-br-meta">
                    {x.count === 0 ? '입력 데이터 없음' : `총 ${x.count}명 · 직원 ${x.staff} · 알바 ${x.alba}`}
                  </div>
                </div>
                <div className="md-br-right">
                  <div className={`md-br-amt ${branchMetric !== 'wage' ? 'ded' : ''}`}>
                    {fmt(metric.amount(x))}<small> 원</small>
                  </div>
                  {x.count > 0 && (
                    <>
                      <div className="md-br-split">
                        {branchMetric === 'major'
                          ? `직원 ${x.staff}명분 (알바 해당없음)`
                          : `직원 ${fmt(metric.staff(x))} · 알바 ${fmt(metric.alba(x))}`}
                      </div>
                      <div className="md-br-prog">
                        <div className="md-br-prog-bar">
                          <div className="md-br-prog-fill" style={{ width: `${Math.round(x.finalCount / x.count * 100)}%` }} />
                        </div>
                        <span className="md-br-prog-txt">마감 {x.finalCount}/{x.count}</span>
                      </div>
                    </>
                  )}
                </div>
                <div className="md-br-chev">›</div>
              </div>
            ))}
          </>
        ) : (
          /* ───────── 단일 지점 상세 ───────── */
          <>
            <button className="md-back-inline" onClick={() => setBranch(ALL)}>← 전 지점으로</button>

            <div className="md-meta-line">
              <span>👤 인원 <b>{records.length}명</b> <em>(직원 {curStaff}·알바 {curAlba})</em></span>
              <span>✓ 마감 <b>{curFinal}/{records.length}명</b></span>
            </div>

            {records.length > 0 && (
              <>
                {/* 핵심: 공제 전 금액 → (공제) → 실지급액 */}
                <div className="md-money">
                  <div className="md-money-card">
                    <div className="md-money-k">공제 전 금액<span>세전 인건비(월급)</span></div>
                    <div className="md-money-v">{fmt(totalGrand)}<small>원</small></div>
                  </div>
                  <div className="md-money-mid">
                    <div className="md-money-minus">− 4대보험 {fmt(curMajor)}원</div>
                    <div className="md-money-minus">− 원천세 {fmt(curWithhold)}원</div>
                  </div>
                  <div className="md-money-card primary">
                    <div className="md-money-k">실지급액<span>실제 통장 출금액</span></div>
                    <div className="md-money-v gold">{fmt(curStaffNet + curAlbaNet)}<small>원</small></div>
                  </div>
                </div>

                <div className="md-split-row">
                  <div className="md-split-card">
                    <div className="md-split-tag staff">직원 {curStaff}명</div>
                    <div className="md-split-line"><span className="md-split-k">공제 전</span><span className="md-split-v">{fmt(curStaffTotal)}원</span></div>
                    <div className="md-split-line"><span className="md-split-k">실지급</span><span className="md-split-v gold">{fmt(curStaffNet)}원</span></div>
                  </div>
                  <div className="md-split-card">
                    <div className="md-split-tag alba">알바 {curAlba}명</div>
                    <div className="md-split-line"><span className="md-split-k">공제 전</span><span className="md-split-v">{fmt(curAlbaTotal)}원</span></div>
                    <div className="md-split-line"><span className="md-split-k">실지급</span><span className="md-split-v gold">{fmt(curAlbaNet)}원</span></div>
                  </div>
                </div>
              </>
            )}

            {records.length === 0 ? (
              <p className="md-empty">해당 월의 데이터가 없습니다.</p>
            ) : (() => {
              const cS = { padding: '8px 12px', textAlign: 'right', fontVariantNumeric: 'tabular-nums', borderBottom: '1px solid #ececec', whiteSpace: 'nowrap' }
              const hS = { ...cS, textAlign: 'center', color: '#8a8170', fontWeight: 700, background: '#f3efe6', borderBottom: '1px solid #d8d3c8' }
              const nS = { ...cS, textAlign: 'left', fontWeight: 700, color: '#1a1a1a' }
              return (
                <>
                <div style={{ overflowX: 'auto', border: '1px solid #e2ded5', borderRadius: 12, background: '#fff' }}>
                  <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 13, minWidth: 580 }}>
                    <thead>
                      <tr>
                        <th style={{ ...hS, textAlign: 'left' }}>이름</th>
                        <th style={hS}>구분</th>
                        <th style={hS}>세전</th>
                        <th style={{ ...hS, color: '#c0504a' }}>4대보험</th>
                        <th style={{ ...hS, color: '#c0504a' }}>원천세</th>
                        <th style={{ ...hS, background: '#ece7da' }}>실지급</th>
                        <th style={hS}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedRecords.map(r => (
                        <tr key={r.id}>
                          <td style={nS}>{r.emp_name}</td>
                          <td style={{ ...cS, textAlign: 'center', color: r.emp_type === '직원' ? '#2f6bbf' : '#b07a1e' }}>{r.emp_type || '알바'}</td>
                          <td style={cS}>{fmt(fixGrand(r))}</td>
                          <td style={{ ...cS, color: '#c0504a' }}>{recMajorIns(r) ? fmt(recMajorIns(r)) : '·'}</td>
                          <td style={{ ...cS, color: '#c0504a' }}>{recWithholding(r) ? fmt(recWithholding(r)) : '·'}</td>
                          <td style={{ ...cS, fontWeight: 800, background: '#faf8f3' }}>{fmt(transferAmt(r))}</td>
                          <td style={{ ...cS, textAlign: 'center' }}><button onClick={() => deleteRecord(r.id, r.emp_name)} style={{ color: '#c9a', background: 'none', border: 'none', cursor: 'pointer', fontSize: 13 }}>✕</button></td>
                        </tr>
                      ))}
                      <tr>
                        <td style={{ ...nS, fontWeight: 800, background: '#f3efe6' }} colSpan={2}>합계 ({sortedRecords.length}명)</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#f3efe6' }}>{fmt(totalGrand)}</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#f3efe6', color: '#c0504a' }}>{fmt(curMajor)}</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#f3efe6', color: '#c0504a' }}>{fmt(curWithhold)}</td>
                        <td style={{ ...cS, fontWeight: 800, background: '#ece7da' }}>{fmt(curStaffNet + curAlbaNet)}</td>
                        <td style={{ ...cS, background: '#f3efe6' }}></td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                {recordOnlyRecs.length > 0 && (
                  <div style={{ marginTop: 8, fontSize: 12, color: '#b45309', background: '#fdf3e2', border: '1px solid #ecdcb0', borderRadius: 8, padding: '8px 12px' }}>
                    🔒 <b>기록용(집계 제외) {recordOnlyRecs.length}명</b> — {recordOnlyRecs.map(r => r.emp_name).join(', ')} · 이 인원은 위 합계·이체에서 빠져요. 실제 지급 대상이면 해당 직원의 <b>기록용 제외</b> 체크를 풀어주세요.
                  </div>
                )}
              </>
            )
          })()}
          </>
        )}
      </div>
    </>
  )
}
