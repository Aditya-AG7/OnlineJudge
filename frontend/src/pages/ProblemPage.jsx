import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  Group, Panel, Separator
} from 'react-resizable-panels';
import {
  ArrowLeft, Clock, HardDrive, Tag, Sparkles,
  AlertCircle, RefreshCw, Terminal, FileText, Code2, Send,
  CheckCircle2, XCircle, X, Check, Plus, Layers,
  ChevronLeft, ChevronRight, ChevronDown, ChevronUp
} from 'lucide-react';
import { problemAPI, compileAPI, submissionAPI, formatAPI, aiAPI } from '../services/api';
import { useProblemActions } from '../context/ProblemActionsContext';
import { MarkdownRenderer } from '../components/MarkdownRenderer';
import {
  canFormatLanguage,
  resolveSubmissionVerdict,
  getVerdictDisplay,
  validateSubmitRequestPayload,
} from '../config/runtimeConfig';
import { executeSequentialRunBatch } from '../services/executionRunner';
import './ProblemPage.css';

// Starter code templates per language
const STARTER_TEMPLATES = {
  cpp: `#include <iostream>
using namespace std;

int main() {
    // Write your solution here
    return 0;
}`,
  c: `#include <stdio.h>

int main() {
    // Write your solution here
    return 0;
}`,
  java: `public class Main {
    public static void main(String[] args) {
        // Write your solution here
    }
}`,
  python: `# Write your solution here\n`,
  javascript: `// Write your solution here\n`,
  js: `// Write your solution here\n`,
};

const LANG_DISPLAY_NAMES = {
  cpp: 'C++',
  c: 'C',
  java: 'Java',
  python: 'Python',
  js: 'JavaScript',
  javascript: 'JavaScript',
};

// Extracted component for displaying submission verdict banner and test case breakdown
const SubmissionVerdictDetails = ({ submission, showBreakdown = true }) => {
  if (!submission) return null;

  const effectiveVerdict = resolveSubmissionVerdict(submission);
  const verdictMeta = getVerdictDisplay(effectiveVerdict);
  const isAccepted = effectiveVerdict === 'Accepted';
  const isCompileFailure =
    effectiveVerdict === 'CompileError' ||
    effectiveVerdict === 'CompilationTimeout' ||
    effectiveVerdict === 'CompilationResourceLimitExceeded';

  const results = Array.isArray(submission.results) ? submission.results : [];
  const passedCount = results.filter((r) => r.verdict === 'Passed').length;
  const totalCount = submission.total_test_cases ?? submission.problem?.total_test_cases ?? results.length;

  const sampleResults = results.filter((resItem) => resItem.testcase?.is_sample);

  return (
    <div className="submission-result-view">
      {/* Verdict Banner Card */}
      <div className={`overall-verdict-card verdict-${verdictMeta.cssKey}`}>
        <div className="verdict-icon-group">
          {isAccepted ? (
            <CheckCircle2 size={26} className="icon-accepted" />
          ) : (
            <XCircle size={26} className="icon-rejected" />
          )}
          <div>
            <h3 className="verdict-title">{verdictMeta.label}</h3>
            <div className="verdict-meta-container" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginTop: '0.2rem', flexWrap: 'wrap' }}>
              {!isCompileFailure && (
                <>
                  <span className="verdict-meta">
                    {passedCount} / {totalCount} test cases passed
                  </span>
                  <span style={{ color: 'var(--color-text-muted)', fontSize: '0.75rem' }}>•</span>
                </>
              )}
              <span className="verdict-meta">
                Max Exec Time: {submission.exec_time_ms || 0} ms
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Test Case Breakdown (Rendered only when showBreakdown is true) */}
      {showBreakdown && (
        <>
          {isCompileFailure ? (
            <div className="code-output-block error-block" style={{ marginTop: '0.75rem' }}>
              <span className="output-block-label text-red">Compilation Failed:</span>
              <pre className="code-output-text">
                {submission.compile_error || 'Your code failed to compile. No test cases were executed.'}
              </pre>
            </div>
          ) : (
            <div className="testcase-results-list">
              <h4 className="tc-results-heading">Test Case Breakdown</h4>
              {sampleResults.length > 0 ? (
                sampleResults.map((resItem, idx) => {
                  const isPassed = resItem.verdict === 'Passed';
                  const tcVerdictMeta = getVerdictDisplay(resItem.verdict);

                  return (
                    <div key={resItem._id || idx} className={`tc-result-item ${isPassed ? 'passed' : 'failed'}`}>
                      <div className="tc-result-header">
                        <div className="tc-title-meta">
                          <span className="tc-num">Sample Case #{idx + 1}</span>
                          <span className="sample-badge sample">Sample</span>
                        </div>

                        <div className="tc-status-meta">
                          <span className={`tc-verdict-tag verdict-${tcVerdictMeta.cssKey}`}>
                            {isPassed ? <Check size={12} /> : <X size={12} />}
                            <span>{tcVerdictMeta.label}</span>
                          </span>
                          <span className="tc-time">{resItem.exec_time_ms || 0} ms</span>
                        </div>
                      </div>

                      {/* Failed Sample Case Diff */}
                      {!isPassed && resItem.testcase && (
                        <div className="tc-sample-diff-box">
                          {resItem.testcase.input && (
                            <div className="diff-item">
                              <span className="diff-lbl">Input (stdin):</span>
                              <pre className="diff-val">{resItem.testcase.input}</pre>
                            </div>
                          )}
                          {resItem.testcase.output && (
                            <div className="diff-item">
                              <span className="diff-lbl">Expected Output:</span>
                              <pre className="diff-val">{resItem.testcase.output}</pre>
                            </div>
                          )}
                          {resItem.stderr && (
                            <div className="diff-item">
                              <span className="diff-lbl text-amber">Stderr:</span>
                              <pre className="diff-val text-amber">{resItem.stderr}</pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              ) : (
                <p className="no-cases-text">
                  {totalCount > 0
                    ? 'All evaluated test cases are hidden.'
                    : 'No sample test case details available.'}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};

export const ProblemPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const { setActions } = useProblemActions();

  const [problem, setProblem] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [language, setLanguage] = useState('cpp');
  const [code, setCode] = useState(STARTER_TEMPLATES.cpp);

  const handleLanguageChange = (e) => {
    const newLang = e.target.value;
    if (newLang === language) return;

    const isTemplateCode = Object.values(STARTER_TEMPLATES).some(
      (template) => template.trim() === code.trim()
    );

    if (!isTemplateCode) {
      const confirmed = window.confirm(
        'Switching language will overwrite your current code. Are you sure you want to proceed?'
      );
      if (!confirmed) {
        return;
      }
    }

    setLanguage(newLang);
    setCode(STARTER_TEMPLATES[newLang]);
  };

  // Execution & Submission States
  const [running, setRunning] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formatting, setFormatting] = useState(false);
  const [runProgress, setRunProgress] = useState(null);
  const [uncertainSubmitPending, setUncertainSubmitPending] = useState(false);
  const [gettingHint, setGettingHint] = useState(false);
  const [hintContent, setHintContent] = useState(null);
  const [hintError, setHintError] = useState(null);
  const [isHintModalOpen, setIsHintModalOpen] = useState(false);
  const [activeOutputTab, setActiveOutputTab] = useState('testcase'); // 'testcase' | 'run' | 'submission'
  const [runResult, setRunResult] = useState(null);
  const [submissionResult, setSubmissionResult] = useState(null);
  const [apiError, setApiError] = useState(null);

  // Synchronous action lock & lifecycle cancellation refs
  const activeActionRef = useRef(null);
  const activeRequestAbortRef = useRef(null);
  const pageEpochRef = useRef(0);

  const tryBeginAction = (actionType) => {
    if (activeActionRef.current !== null) {
      return false;
    }
    activeActionRef.current = actionType;
    return true;
  };

  const endAction = (actionType) => {
    if (activeActionRef.current === actionType) {
      activeActionRef.current = null;
    }
  };

  // Left Panel Tabs & Submissions State
  const [activeLeftTab, setActiveLeftTab] = useState('description'); // 'description' | 'submissions'
  const [submissionsList, setSubmissionsList] = useState([]);
  const [loadingSubmissions, setLoadingSubmissions] = useState(false);
  const [submissionsError, setSubmissionsError] = useState(null);
  const [selectedSubmissionDetail, setSelectedSubmissionDetail] = useState(null);
  const [loadingSubmissionDetail, setLoadingSubmissionDetail] = useState(false);
  const [submissionDetailError, setSubmissionDetailError] = useState(null);

  // Custom Testcases State
  const [customTestCases, setCustomTestCases] = useState([]);
  const [activeTestcaseTabId, setActiveTestcaseTabId] = useState(null);

  const descPanelRef = useRef(null);
  const outputPanelRef = useRef(null);
  const [isDescCollapsed, setIsDescCollapsed] = useState(false);
  const [isOutputCollapsed, setIsOutputCollapsed] = useState(false);

  const toggleDescPanel = () => {
    const panel = descPanelRef.current;
    if (panel) {
      if (panel.isCollapsed()) {
        panel.expand();
        setIsDescCollapsed(false);
      } else {
        panel.collapse();
        setIsDescCollapsed(true);
      }
    }
  };

  const toggleOutputPanel = () => {
    const panel = outputPanelRef.current;
    if (panel) {
      if (panel.isCollapsed()) {
        panel.expand();
        setIsOutputCollapsed(false);
      } else {
        panel.collapse();
        setIsOutputCollapsed(true);
      }
    }
  };

  const handleOutputTabClick = (tab) => {
    setActiveOutputTab(tab);
    if (outputPanelRef.current && outputPanelRef.current.isCollapsed()) {
      outputPanelRef.current.expand();
      setIsOutputCollapsed(false);
    }
  };

  // Format Code handler (POST /format)
  const handleFormat = async () => {
    if (!code) return;

    if (!canFormatLanguage(language)) {
      setApiError(`Code formatting for ${LANG_DISPLAY_NAMES[language] || language} is not enabled in this environment.`);
      return;
    }

    if (!tryBeginAction('format')) {
      return;
    }

    const epoch = pageEpochRef.current;
    const controller = new AbortController();
    activeRequestAbortRef.current = controller;

    setFormatting(true);
    setApiError(null);
    setUncertainSubmitPending(false);

    try {
      const res = await formatAPI.formatCode(
        {
          source_code: code,
          language,
        },
        { signal: controller.signal }
      );

      if (pageEpochRef.current !== epoch || controller.signal.aborted) {
        return;
      }

      if (res && typeof res.formatted_code === 'string') {
        setCode(res.formatted_code);
      }
    } catch (err) {
      if (err?.isCancelled || pageEpochRef.current !== epoch) {
        return;
      }
      console.error('Format code error:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      setApiError(err.message || 'Failed to format code.');
    } finally {
      if (activeRequestAbortRef.current === controller) {
        activeRequestAbortRef.current = null;
      }
      endAction('format');
      if (pageEpochRef.current === epoch) {
        setFormatting(false);
      }
    }
  };

  // AI Hint handler (POST /ai/hint)
  const handleGetHint = async () => {
    if (gettingHint || !code) return;

    setGettingHint(true);
    setHintError(null);
    setHintContent(null);
    setIsHintModalOpen(true);

    try {
      const res = await aiAPI.getHint({
        problem_id: id,
        source_code: code,
      });

      if (res && res.hint) {
        setHintContent(res.hint);
      } else {
        setHintError('No hint returned from server.');
      }
    } catch (err) {
      console.error('Get AI hint error:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      setHintError(err.message || 'Failed to fetch AI hint.');
    } finally {
      setGettingHint(false);
    }
  };

  // Tab key indentation handler for code editor
  const handleKeyDown = (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      if (activeActionRef.current === 'format' || formatting) {
        return;
      }
      const textarea = e.target;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const indent = '    '; // 4 spaces

      if (e.shiftKey) {
        // Dedent
        const beforeStart = code.substring(0, start);
        const lineStart = beforeStart.lastIndexOf('\n') + 1;
        const currentLine = code.substring(lineStart, end);

        if (currentLine.startsWith(indent)) {
          const newCode = code.substring(0, lineStart) + currentLine.substring(indent.length);
          setCode(newCode);
          const newPos = Math.max(lineStart, start - indent.length);
          setTimeout(() => {
            textarea.selectionStart = textarea.selectionEnd = newPos;
          }, 0);
        } else if (currentLine.startsWith(' ')) {
          const match = currentLine.match(/^ +/);
          const spacesToRemove = match ? Math.min(match[0].length, 4) : 0;
          if (spacesToRemove > 0) {
            const newCode = code.substring(0, lineStart) + currentLine.substring(spacesToRemove);
            setCode(newCode);
            const newPos = Math.max(lineStart, start - spacesToRemove);
            setTimeout(() => {
              textarea.selectionStart = textarea.selectionEnd = newPos;
            }, 0);
          }
        }
      } else {
        // Indent
        if (start === end) {
          const newCode = code.substring(0, start) + indent + code.substring(end);
          setCode(newCode);
          const newPos = start + indent.length;
          setTimeout(() => {
            textarea.selectionStart = textarea.selectionEnd = newPos;
          }, 0);
        } else {
          const before = code.substring(0, start);
          const lineStart = before.lastIndexOf('\n') + 1;
          const selectedText = code.substring(lineStart, end);
          const indentedText = selectedText.split('\n').map(line => indent + line).join('\n');
          const newCode = code.substring(0, lineStart) + indentedText + code.substring(end);
          setCode(newCode);
          const newStart = start + indent.length;
          const newEnd = end + (indentedText.length - selectedText.length);
          setTimeout(() => {
            textarea.selectionStart = newStart;
            textarea.selectionEnd = newEnd;
          }, 0);
        }
      }
    }
  };

  const fetchProblemDetails = async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await problemAPI.getProblemById(id);
      setProblem(data);
      if (data && data.test_cases && data.test_cases.length > 0) {
        setActiveTestcaseTabId(data.test_cases[0]._id || 'sample-0');
      }
    } catch (err) {
      console.error('Failed to fetch problem details:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      setError(err.message || 'Failed to load problem details');
    } finally {
      setLoading(false);
    }
  };

  const fetchSubmissionsList = async () => {
    setLoadingSubmissions(true);
    setSubmissionsError(null);
    try {
      const data = await submissionAPI.getSubmissions({ problem_id: id });
      const sorted = (Array.isArray(data) ? data : []).sort((a, b) => {
        return new Date(b.submitted_at || b.createdAt || 0) - new Date(a.submitted_at || a.createdAt || 0);
      });
      setSubmissionsList(sorted);
    } catch (err) {
      console.error('Failed to fetch submissions list:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      setSubmissionsError(err.message || 'Failed to load submissions list');
    } finally {
      setLoadingSubmissions(false);
    }
  };

  const handleLeftTabClick = (tab) => {
    setActiveLeftTab(tab);
    if (tab === 'submissions') {
      fetchSubmissionsList();
    }
  };

  const handleSelectSubmissionRow = async (submissionId) => {
    setLoadingSubmissionDetail(true);
    setSubmissionDetailError(null);
    try {
      const detail = await submissionAPI.getSubmissionById(submissionId);
      setSelectedSubmissionDetail(detail);
    } catch (err) {
      console.error('Failed to fetch submission detail:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      setSubmissionDetailError(err.message || 'Failed to load submission details');
    } finally {
      setLoadingSubmissionDetail(false);
    }
  };

  useEffect(() => {
    const epoch = ++pageEpochRef.current;

    if (id) {
      fetchProblemDetails();
      setRunResult(null);
      setRunProgress(null);
      setSubmissionResult(null);
      setApiError(null);
      setUncertainSubmitPending(false);
      setSelectedSubmissionDetail(null);
      if (STARTER_TEMPLATES[language]) {
        setCode(STARTER_TEMPLATES[language]);
      }
    }

    return () => {
      if (pageEpochRef.current === epoch) {
        pageEpochRef.current += 1;
      }
      if (activeRequestAbortRef.current) {
        activeRequestAbortRef.current.abort();
        activeRequestAbortRef.current = null;
      }
      activeActionRef.current = null;
    };
  }, [id]);

  // Combined testcases list (sample test cases + user-added custom test cases)
  const sampleTestCases = (problem?.test_cases || []).map((tc, idx) => ({
    id: tc._id || `sample-${idx}`,
    name: `Case ${idx + 1}`,
    input: tc.input || '',
    output: tc.output || '',
    isSample: true,
  }));

  const formattedCustomCases = customTestCases.map((tc, idx) => ({
    id: tc.id,
    name: `Custom ${idx + 1}`,
    input: tc.input || '',
    output: null,
    isCustom: true,
  }));

  const allTestCases = [...sampleTestCases, ...formattedCustomCases];

  // Set default active tab ID if unselected
  useEffect(() => {
    if (!activeTestcaseTabId && allTestCases.length > 0) {
      setActiveTestcaseTabId(allTestCases[0].id);
    }
  }, [allTestCases, activeTestcaseTabId]);

  const handleAddCustomCase = () => {
    const newId = `custom-${Date.now()}`;
    const newCase = { id: newId, input: '' };
    setCustomTestCases(prev => [...prev, newCase]);
    setActiveTestcaseTabId(newId);
    setActiveOutputTab('testcase');
  };

  const handleRemoveCustomCase = (caseId, e) => {
    e.stopPropagation();
    setCustomTestCases(prev => prev.filter(c => c.id !== caseId));
    if (activeTestcaseTabId === caseId) {
      const remaining = allTestCases.filter(c => c.id !== caseId);
      setActiveTestcaseTabId(remaining[0]?.id || null);
    }
  };

  const handleUpdateCustomCaseInput = (caseId, newInput) => {
    setCustomTestCases(prev => prev.map(c => c.id === caseId ? { ...c, input: newInput } : c));
  };

  // Sequential Handler for Run button (POST /run)
  const handleRun = async () => {
    if (!tryBeginAction('run')) return;

    const epoch = pageEpochRef.current;
    const controller = new AbortController();
    activeRequestAbortRef.current = controller;

    // Immutable snapshot of editor state and test cases at trigger time
    const snapshotLanguage = language;
    const snapshotCode = code;
    const snapshotCases = allTestCases.map((tc) => ({ ...tc }));

    if (outputPanelRef.current && outputPanelRef.current.isCollapsed()) {
      outputPanelRef.current.expand();
      setIsOutputCollapsed(false);
    }

    setRunning(true);
    setRunProgress(snapshotCases.length > 0 ? { current: 1, total: snapshotCases.length } : null);
    setApiError(null);
    setUncertainSubmitPending(false);
    setRunResult(null);
    setActiveOutputTab('run');

    try {
      const batchResult = await executeSequentialRunBatch({
        language: snapshotLanguage,
        sourceCode: snapshotCode,
        testCases: snapshotCases,
        runCodeFn: compileAPI.runCode,
        signal: controller.signal,
        onProgress: (progress) => {
          if (pageEpochRef.current === epoch && !controller.signal.aborted) {
            setRunProgress(progress);
          }
        },
        onCaseComplete: (partialCases) => {
          if (pageEpochRef.current === epoch && !controller.signal.aborted) {
            setRunResult({
              status: 'Partial',
              cases: partialCases,
            });
          }
        },
      });

      if (pageEpochRef.current !== epoch || controller.signal.aborted || batchResult.cancelled) {
        return;
      }

      if (batchResult.validationError) {
        setApiError(batchResult.validationError);
        return;
      }

      if (batchResult.ok) {
        if (batchResult.mode === 'single') {
          setRunResult({
            mode: 'single',
            ...batchResult.singleResult,
          });
        } else if (batchResult.compileError) {
          setRunResult({
            status: 'CompileError',
            error: batchResult.compileError,
          });
        } else {
          setRunResult({
            status: 'Success',
            cases: batchResult.cases,
          });
        }
        return;
      }

      if (batchResult.cases && batchResult.cases.length > 0) {
        setRunResult({
          status: 'Partial',
          cases: batchResult.cases,
        });
      }

      const err = batchResult.error;
      if (err?.status === 401) {
        navigate('/login');
        return;
      }
      setApiError(err?.message || 'Execution failed due to server or network error.');
    } catch (err) {
      if (err?.isCancelled || pageEpochRef.current !== epoch) {
        return;
      }
      console.error('Run error:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      setApiError(err.message || 'Execution failed due to server or network error.');
    } finally {
      if (activeRequestAbortRef.current === controller) {
        activeRequestAbortRef.current = null;
      }
      endAction('run');
      if (pageEpochRef.current === epoch) {
        setRunning(false);
        setRunProgress(null);
      }
    }
  };

  // Handler for Submit button (POST /submissions & GET /submissions/:id)
  const handleSubmit = async () => {
    const validation = validateSubmitRequestPayload({
      problem_id: id,
      language,
      source_code: code,
    });
    if (!validation.valid) {
      setApiError(validation.error);
      setActiveOutputTab('submission');
      return;
    }

    if (!tryBeginAction('submit')) return;

    const epoch = pageEpochRef.current;
    const controller = new AbortController();
    activeRequestAbortRef.current = controller;

    if (outputPanelRef.current && outputPanelRef.current.isCollapsed()) {
      outputPanelRef.current.expand();
      setIsOutputCollapsed(false);
    }

    setSubmitting(true);
    setApiError(null);
    setUncertainSubmitPending(false);
    setActiveOutputTab('submission');

    try {
      const initialRes = await submissionAPI.submitCode(
        {
          problem_id: id,
          source_code: code,
          language,
        },
        { signal: controller.signal }
      );

      if (pageEpochRef.current !== epoch || controller.signal.aborted) {
        return;
      }

      if (initialRes && initialRes._id) {
        try {
          const fullSubmission = await submissionAPI.getSubmissionById(initialRes._id, {
            signal: controller.signal,
          });
          if (pageEpochRef.current !== epoch || controller.signal.aborted) {
            return;
          }
          setSubmissionResult({
            ...fullSubmission,
            verdict_detail: initialRes.verdict_detail || fullSubmission.verdict_detail,
            compile_error: initialRes.compile_error || fullSubmission.compile_error,
          });
        } catch {
          setSubmissionResult(initialRes);
        }
      } else {
        setSubmissionResult(initialRes);
      }
      fetchSubmissionsList();
    } catch (err) {
      if (err?.isCancelled || pageEpochRef.current !== epoch) {
        return;
      }
      console.error('Submit error:', err);
      if (err.status === 401) {
        navigate('/login');
        return;
      }
      if (err.status === 504 || err.isTimeout || err.isNetworkError) {
        setUncertainSubmitPending(true);
      }
      setApiError(err.message || 'Submission failed due to server or network error.');
    } finally {
      if (activeRequestAbortRef.current === controller) {
        activeRequestAbortRef.current = null;
      }
      endAction('submit');
      if (pageEpochRef.current === epoch) {
        setSubmitting(false);
      }
    }
  };

  const handleRunRef = useRef(handleRun);
  handleRunRef.current = handleRun;

  const handleSubmitRef = useRef(handleSubmit);
  handleSubmitRef.current = handleSubmit;

  useEffect(() => {
    const onRun = () => handleRunRef.current();
    const onSubmit = () => handleSubmitRef.current();

    setActions({
      onRun,
      onSubmit,
      running,
      submitting,
      formatting,
    });
    return () => setActions(null);
  }, [running, submitting, formatting, setActions]);

  if (loading) {
    return (
      <div className="problem-page-state-wrapper">
        <div className="state-card loading-state">
          <RefreshCw size={36} className="spin-icon text-red" />
          <p className="state-title">Fetching Problem Specification...</p>
          <p className="state-desc">Loading statement, constraints, and test cases for problem {id}</p>
        </div>
      </div>
    );
  }

  if (error || !problem) {
    return (
      <div className="problem-page-state-wrapper">
        <button className="btn-secondary btn-sm" onClick={() => navigate('/problems')} style={{ marginBottom: '1.5rem' }}>
          <ArrowLeft size={16} />
          <span>Back to Problems</span>
        </button>
        <div className="state-card error-state">
          <AlertCircle size={40} className="text-red" />
          <p className="state-title">Problem Not Found</p>
          <p className="state-desc">{error || 'The requested problem could not be loaded.'}</p>
        </div>
      </div>
    );
  }

  const difficultyClass = `diff-${(problem.difficulty || 'easy').toLowerCase()}`;
  const currentTestcase = allTestCases.find(tc => tc.id === activeTestcaseTabId) || allTestCases[0];
  const currentResultCase = runResult?.cases?.find(c => c.id === activeTestcaseTabId) || runResult?.cases?.[0];

  return (
    <div className="problem-page-container">
      {/* Two-Panel Layout */}
      <Group orientation="horizontal" className="problem-workspace-grid">

        {/* ================= LEFT PANEL: Problem Details ================= */}
        <Panel
          panelRef={descPanelRef}
          defaultSize={45}
          minSize={20}
          collapsible={true}
          collapsedSize={50}
          onResize={() => {
            if (descPanelRef.current) {
              setIsDescCollapsed(descPanelRef.current.isCollapsed());
            }
          }}
          className="problem-left-panel"
        >
          {isDescCollapsed ? (
            <div className="collapsed-desc-strip">
              <button
                type="button"
                className="btn-panel-toggle"
                onClick={toggleDescPanel}
                title="Expand Description"
              >
                <ChevronRight size={16} />
              </button>
              <span className="collapsed-desc-title">
                {activeLeftTab === 'submissions' ? 'Submissions' : 'Description'}
              </span>
            </div>
          ) : (
            <div className="panel-content-container">
              {/* Tab Switcher Header */}
              <div className="left-panel-tab-header">
                <div className="left-panel-tab-btns">
                  <button
                    type="button"
                    className={`left-panel-tab-btn ${activeLeftTab === 'description' ? 'active' : ''}`}
                    onClick={() => handleLeftTabClick('description')}
                  >
                    <FileText size={14} />
                    <span>Description</span>
                  </button>
                  <button
                    type="button"
                    className={`left-panel-tab-btn ${activeLeftTab === 'submissions' ? 'active' : ''}`}
                    onClick={() => handleLeftTabClick('submissions')}
                  >
                    <Layers size={14} />
                    <span>Submissions</span>
                  </button>
                </div>

                <button
                  type="button"
                  className="btn-panel-toggle"
                  onClick={toggleDescPanel}
                  title="Collapse Description"
                >
                  <ChevronLeft size={16} />
                </button>
              </div>

              {activeLeftTab === 'description' ? (
                <>
                  {/* Header Card */}
                  <div className="panel-section header-section">
                    <div className="panel-title-header-row">
                      <h1 className="problem-main-title">{problem.title}</h1>
                    </div>

                    <div className="problem-meta-row">
                      <span className={`diff-badge ${difficultyClass}`}>
                        {problem.difficulty || 'Easy'}
                      </span>

                      <div className="limits-pills-group">
                        <span className="meta-pill" title="Time Limit">
                          <Clock size={13} />
                          <span>{problem.time_limit_ms || 2000} ms</span>
                        </span>
                        <span className="meta-pill" title="Memory Limit">
                          <HardDrive size={13} />
                          <span>{Math.round((problem.memory_limit_kb || 262144) / 1024)} MB</span>
                        </span>
                      </div>
                    </div>

                    {problem.tags && problem.tags.length > 0 && (
                      <div className="problem-tags-row">
                        {problem.tags.map((tag, idx) => (
                          <span key={idx} className="problem-tag-chip">
                            <Tag size={11} style={{ marginRight: 4 }} />
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Statement Section */}
                  <div className="panel-section">
                    <div className="section-header">
                      <FileText size={18} className="icon-accent" />
                      <h2>Problem Statement</h2>
                    </div>
                    <div className="statement-text">
                      {problem.statement}
                    </div>
                  </div>

                  {/* Constraints Section */}
                  {problem.constraints && (
                    <div className="panel-section">
                      <div className="section-header">
                        <Sparkles size={18} className="icon-accent" />
                        <h2>Constraints</h2>
                      </div>
                      <pre className="constraints-block">
                        {problem.constraints}
                      </pre>
                    </div>
                  )}

                  {/* Sample Test Cases Section */}
                  <div className="panel-section">
                    <div className="section-header">
                      <Terminal size={18} className="icon-accent" />
                      <h2>Sample Test Cases</h2>
                    </div>

                    {problem.test_cases && problem.test_cases.length > 0 ? (
                      <div className="sample-cases-container">
                        {problem.test_cases.map((tc, idx) => (
                          <div key={tc._id || idx} className="sample-case-card">
                            <div className="sample-case-title">Sample Case #{idx + 1}</div>
                            <div className="sample-case-grid">
                              <div className="sample-box">
                                <span className="box-label">Input</span>
                                <pre className="box-code">{tc.input}</pre>
                              </div>
                              <div className="sample-box">
                                <span className="box-label">Output</span>
                                <pre className="box-code">{tc.output}</pre>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="no-cases-text">No sample test cases provided.</p>
                    )}
                  </div>
                </>
              ) : (
                /* SUBMISSIONS TAB CONTENT */
                <div className="left-panel-submissions-wrapper">
                  {selectedSubmissionDetail ? (
                    /* Detail View */
                    <div className="submission-detail-view">
                      <button
                        type="button"
                        className="btn-back-link"
                        onClick={() => setSelectedSubmissionDetail(null)}
                        style={{ marginBottom: '1rem' }}
                      >
                        <ArrowLeft size={16} />
                        <span>Back to Submissions</span>
                      </button>

                      {loadingSubmissionDetail ? (
                        <div className="output-loading-state">
                          <RefreshCw size={22} className="spin-icon text-red" />
                          <span>Loading submission details...</span>
                        </div>
                      ) : submissionDetailError ? (
                        <div className="alert-banner error">
                          <AlertCircle size={18} />
                          <span>{submissionDetailError}</span>
                        </div>
                      ) : (
                        <>
                          <SubmissionVerdictDetails submission={selectedSubmissionDetail} showBreakdown={false} />

                          <div className="submission-code-section" style={{ marginTop: '1.25rem' }}>
                            <h4 className="tc-results-heading">
                              Submitted Code ({LANG_DISPLAY_NAMES[selectedSubmissionDetail.language] || selectedSubmissionDetail.language || 'C++'})
                            </h4>
                            <pre className="submission-code-block">
                              <code>{selectedSubmissionDetail.source_code || '// No source code available'}</code>
                            </pre>
                          </div>
                        </>
                      )}
                    </div>
                  ) : (
                    /* List View */
                    <div className="submissions-list-view">
                      {loadingSubmissions ? (
                        <div className="output-loading-state">
                          <RefreshCw size={22} className="spin-icon text-red" />
                          <span>Fetching submissions...</span>
                        </div>
                      ) : submissionsError ? (
                        <div className="alert-banner error">
                          <AlertCircle size={18} />
                          <span>{submissionsError}</span>
                        </div>
                      ) : submissionsList.length === 0 ? (
                        <div className="output-placeholder-state" style={{ minHeight: '200px' }}>
                          <span className="output-placeholder-text">No submissions yet</span>
                        </div>
                      ) : (
                        <div className="submissions-table-container">
                          <div className="submissions-table-header">
                            <span>Status</span>
                            <span>Language</span>
                            <span>Submitted At</span>
                          </div>
                          <div className="submissions-list">
                            {submissionsList.map((sub) => {
                              const rowVerdict = getVerdictDisplay(resolveSubmissionVerdict(sub));

                              return (
                                <div
                                  key={sub._id}
                                  className="submission-row"
                                  onClick={() => handleSelectSubmissionRow(sub._id)}
                                >
                                  <div className="submission-row-status">
                                    <span className={`verdict-tag verdict-${rowVerdict.cssKey}`}>
                                      {rowVerdict.label}
                                    </span>
                                  </div>
                                  <div className="submission-row-lang">
                                    <span>{LANG_DISPLAY_NAMES[sub.language] || sub.language || 'C++'}</span>
                                  </div>
                                  <div className="submission-row-time">
                                    <span>{new Date(sub.submitted_at || sub.createdAt).toLocaleString()}</span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

        </Panel>

        <Separator className="resize-handle-horizontal" />

        {/* ================= RIGHT PANEL: Code Editor & Execution ================= */}
        <Panel defaultSize={55} minSize={30} className="problem-right-panel">
          <Group orientation="vertical">
            <Panel defaultSize={50} minSize={30} className="problem-code-editor">

              {/* Editor Header Bar */}
              <div className="editor-header-bar">
                <div className="lang-indicator">
                  <Code2 size={16} className="icon-accent" />
                  <select
                    className="lang-select"
                    value={language}
                    onChange={handleLanguageChange}
                    disabled={running || submitting || formatting}
                  >
                    <option value="cpp">C++</option>
                    <option value="c">C</option>
                    <option value="java">Java</option>
                    <option value="python">Python</option>
                    <option value="javascript">JavaScript</option>
                  </select>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                  <button
                    type="button"
                    className="btn-ai-hint-action"
                    onClick={handleGetHint}
                    disabled={gettingHint || formatting || running || submitting}
                    title="Get AI Hint"
                  >
                    <Sparkles size={13} className="icon-ai-sparkle" />
                    <span>AI Hint</span>
                  </button>

                  <button
                    type="button"
                    className="btn-format-action"
                    onClick={handleFormat}
                    disabled={formatting || running || submitting || !canFormatLanguage(language)}
                    title={
                      canFormatLanguage(language)
                        ? 'Format Code'
                        : `Code formatting is not enabled for ${LANG_DISPLAY_NAMES[language] || language} in this environment`
                    }
                  >
                    <span>{"{ }"}</span>
                  </button>
                </div>
              </div>

              {/* Main Code Editor Area */}
              <div className="editor-area-wrapper">
                <textarea
                  className="code-textarea-placeholder"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="// Write your code here..."
                  spellCheck="false"
                  wrap="off"
                />
              </div>
            </Panel>

            <Separator className="resize-handle-vertical" />

            <Panel
              panelRef={outputPanelRef}
              defaultSize={50}
              minSize={20}
              collapsible={true}
              collapsedSize={36}
              onResize={() => {
                if (outputPanelRef.current) {
                  setIsOutputCollapsed(outputPanelRef.current.isCollapsed());
                }
              }}
              className="problem-output-section"
            >
              {/* Output & Submission Results Section */}
              <div className="output-section-wrapper">

                {/* Tab Header Controls */}
                <div className="output-tabs-header">
                  <div className="tabs-header-left">
                    <button
                      type="button"
                      className={`output-tab-btn ${activeOutputTab === 'testcase' ? 'active' : ''}`}
                      onClick={() => handleOutputTabClick('testcase')}
                    >
                      <Layers size={13} />
                      <span>Testcase</span>
                    </button>

                    <button
                      type="button"
                      className={`output-tab-btn ${activeOutputTab === 'run' ? 'active' : ''}`}
                      onClick={() => handleOutputTabClick('run')}
                    >
                      <Terminal size={13} />
                      <span>Test Result</span>
                    </button>

                    <button
                      type="button"
                      className={`output-tab-btn ${activeOutputTab === 'submission' ? 'active' : ''}`}
                      onClick={() => handleOutputTabClick('submission')}
                    >
                      <Send size={13} />
                      <span>Submission Results</span>
                    </button>
                  </div>

                  <div className="tabs-header-right">
                    <button
                      type="button"
                      className="btn-panel-toggle"
                      onClick={toggleOutputPanel}
                      title={isOutputCollapsed ? "Expand Output" : "Collapse Output"}
                    >
                      {isOutputCollapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                    </button>
                  </div>
                </div>

                {/* Display Area Content */}
                {!isOutputCollapsed && (
                  <div className="output-display-container">

                  {/* Network / Server Error Banner */}
                  {apiError && (
                    <div className="alert-banner error" style={{ marginBottom: '0.75rem', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                        <AlertCircle size={18} />
                        <span>{apiError}</span>
                      </div>
                      {uncertainSubmitPending && (
                        <button
                          type="button"
                          className="btn-secondary btn-sm"
                          onClick={() => {
                            setActiveLeftTab('submissions');
                            fetchSubmissionsList();
                          }}
                        >
                          <RefreshCw size={13} />
                          <span>Refresh Submissions</span>
                        </button>
                      )}
                    </div>
                  )}

                  {/* TAB 1: TESTCASE MANAGEMENT */}
                  {activeOutputTab === 'testcase' && (
                    <div className="testcase-management-view">
                      {/* Testcase Sub-Tabs Row */}
                      <div className="tc-subtabs-row">
                        {allTestCases.map((tc) => (
                          <button
                            key={tc.id}
                            type="button"
                            className={`tc-subtab-pill ${activeTestcaseTabId === tc.id ? 'active' : ''}`}
                            onClick={() => setActiveTestcaseTabId(tc.id)}
                          >
                            <span>{tc.name}</span>
                            {tc.isCustom && (
                              <X
                                size={12}
                                className="tc-remove-icon"
                                onClick={(e) => handleRemoveCustomCase(tc.id, e)}
                              />
                            )}
                          </button>
                        ))}

                        <button
                          type="button"
                          className="btn-add-custom-tc"
                          onClick={handleAddCustomCase}
                          title="Add Custom Test Case"
                        >
                          <Plus size={13} />
                          <span>Add Case</span>
                        </button>
                      </div>

                      {/* Selected Test Case Form / Detail */}
                      {currentTestcase ? (
                        <div className="tc-input-detail-box">
                          <div className="diff-item">
                            <span className="diff-lbl">Input (stdin):</span>
                            {currentTestcase.isCustom ? (
                              <textarea
                                className="custom-input-textarea"
                                value={currentTestcase.input}
                                onChange={(e) => handleUpdateCustomCaseInput(currentTestcase.id, e.target.value)}
                                placeholder="Enter custom stdin input here..."
                                rows={3}
                                spellCheck="false"
                              />
                            ) : (
                              <pre className="diff-val-code">{currentTestcase.input || '(empty)'}</pre>
                            )}
                          </div>

                          {currentTestcase.isSample && (
                            <div className="diff-item" style={{ marginTop: '0.5rem' }}>
                              <span className="diff-lbl">Expected Output:</span>
                              <pre className="diff-val-code expected">{currentTestcase.output || '(empty)'}</pre>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="output-placeholder-state">
                          <span className="output-placeholder-text">
                            No test cases. Click "Add Case" to create a custom test case.
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* TAB 2: RUN OUTPUT / TEST RESULT */}
                  {activeOutputTab === 'run' && (
                    <>
                      {running && (
                        <div className="output-loading-state" style={{ marginBottom: runResult?.cases?.length ? '0.75rem' : 0 }}>
                          <RefreshCw size={22} className="spin-icon text-red" />
                          <span>
                            {runProgress && runProgress.total > 1
                              ? `Running test case ${runProgress.current} of ${runProgress.total}...`
                              : 'Compiling and evaluating test cases...'}
                          </span>
                        </div>
                      )}

                      {runResult ? (
                        <div className="run-result-view">
                          {runResult.status === 'CompileError' ? (
                            <div className="code-output-block error-block">
                              <div className="run-status-header" style={{ marginBottom: '0.5rem' }}>
                                <span className="status-tag status-compileerror">
                                  <AlertCircle size={14} />
                                  <span>Compile Error</span>
                                </span>
                              </div>
                              <span className="output-block-label text-red">Compiler Stderr:</span>
                              <pre className="code-output-text">{runResult.error}</pre>
                            </div>
                          ) : runResult.cases ? (
                            <div className="sample-results-container">
                              {/* Case Sub-Tabs Bar for Results */}
                              <div className="tc-subtabs-row" style={{ marginBottom: '0.75rem' }}>
                                {runResult.cases.map((c) => {
                                  const pillMeta = getVerdictDisplay(c.verdict);
                                  const pillClass = c.verdict === 'NotExecuted'
                                    ? 'verdict-notexecuted'
                                    : c.verdict === 'Passed'
                                      ? 'verdict-passed'
                                      : c.verdict === 'Success' && c.isCustom
                                        ? 'verdict-output'
                                        : 'verdict-failed';
                                  const pillText = c.verdict === 'NotExecuted'
                                    ? 'Not Run'
                                    : c.isSample
                                      ? (c.verdict === 'Passed' ? 'Passed' : pillMeta.label)
                                      : (c.verdict === 'Success' ? 'Output' : pillMeta.label);

                                  return (
                                    <button
                                      key={c.id}
                                      type="button"
                                      className={`tc-subtab-pill ${activeTestcaseTabId === c.id ? 'active' : ''}`}
                                      onClick={() => setActiveTestcaseTabId(c.id)}
                                    >
                                      <span>{c.name}</span>
                                      <span className={`mini-verdict ${pillClass}`}>
                                        {pillText}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>

                              {/* Selected Case Result Card */}
                              {currentResultCase ? (
                                <div className="tc-sample-details-box">
                                  <div className="diff-item">
                                    <span className="diff-lbl">Input (stdin):</span>
                                    <pre className="diff-val-code">{currentResultCase.input || '(empty)'}</pre>
                                  </div>

                                  {currentResultCase.verdict === 'NotExecuted' ? (
                                    <div className="diff-item" style={{ marginTop: '0.5rem' }}>
                                      <span className="diff-lbl">Status:</span>
                                      <pre className="diff-val-code">Not executed (stopped earlier in batch)</pre>
                                    </div>
                                  ) : currentResultCase.isSample ? (
                                    <div className="sample-diff-side-by-side" style={{ marginTop: '0.5rem' }}>
                                      <div className="diff-item">
                                        <span className="diff-lbl">Expected Output:</span>
                                        <pre className="diff-val-code expected">{currentResultCase.expectedOutput || '(empty)'}</pre>
                                      </div>
                                      <div className="diff-item">
                                        <span className="diff-lbl">Actual Output:</span>
                                        <pre className={`diff-val-code ${currentResultCase.verdict === 'Passed' ? 'actual-pass' : 'actual-fail'}`}>
                                          {currentResultCase.actualOutput || currentResultCase.error || '(No output)'}
                                        </pre>
                                      </div>
                                    </div>
                                  ) : (
                                    <div className="diff-item" style={{ marginTop: '0.5rem' }}>
                                      <span className="diff-lbl">Program Output (stdout):</span>
                                      <pre className="diff-val-code actual-pass">
                                        {currentResultCase.actualOutput || currentResultCase.error || '(No output)'}
                                      </pre>
                                    </div>
                                  )}

                                  {currentResultCase.stderr && (
                                    <div className="diff-item" style={{ marginTop: '0.5rem' }}>
                                      <span className="diff-lbl text-amber">Stderr:</span>
                                      <pre className="diff-val-code text-amber">{currentResultCase.stderr}</pre>
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <div className="output-placeholder-state">
                                  <span className="output-placeholder-text">Select a case tab above to view results.</span>
                                </div>
                              )}
                            </div>
                          ) : (
                            /* Single run output fallback */
                            (() => {
                              const singleMeta = getVerdictDisplay(runResult.status);
                              return (
                                <>
                                  <div className="run-status-header">
                                    <span className={`status-tag status-${singleMeta.cssKey}`}>
                                      {runResult.status === 'Success' ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
                                      <span>{singleMeta.label}</span>
                                    </span>
                                  </div>

                                  <div className="code-output-block success-block">
                                    <span className="output-block-label">Program Output (stdout):</span>
                                    <pre className="code-output-text">{runResult.output || runResult.error || '(No stdout output returned)'}</pre>
                                    {runResult.stderr && (
                                      <>
                                        <span className="output-block-label text-amber" style={{ marginTop: '0.5rem' }}>Stderr:</span>
                                        <pre className="code-output-text text-amber">{runResult.stderr}</pre>
                                      </>
                                    )}
                                  </div>
                                </>
                              );
                            })()
                          )}
                        </div>
                      ) : !running ? (
                        <div className="output-placeholder-state">
                          <span className="output-placeholder-text">
                            Click "Run" to execute your solution against test cases.
                          </span>
                        </div>
                      ) : null}
                    </>
                  )}

                  {/* TAB 3: SUBMISSION RESULTS */}
                  {activeOutputTab === 'submission' && (
                    <>
                      {submitting ? (
                        <div className="output-loading-state">
                          <RefreshCw size={22} className="spin-icon text-red" />
                          <span>Evaluating code against problem test cases...</span>
                        </div>
                      ) : submissionResult ? (
                        <SubmissionVerdictDetails submission={submissionResult} />
                      ) : (
                        <div className="output-placeholder-state">
                          <span className="output-placeholder-text">
                            Submit your code to evaluate against all test cases.
                          </span>
                        </div>
                      )}
                    </>
                  )}

                </div>
              )}
            </div>

          </Panel>
          </Group>
        </Panel>

      </Group>

      {/* AI Hint Modal Overlay */}
      {isHintModalOpen && (
        <div className="ai-hint-modal-overlay" onClick={() => setIsHintModalOpen(false)}>
          <div className="ai-hint-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="ai-hint-modal-header">
              <div className="ai-hint-title-group">
                <Sparkles size={18} className="icon-ai-purple" />
                <h3>AI Hint & Complexity</h3>
              </div>
              <button
                type="button"
                className="ai-hint-close-btn"
                onClick={() => setIsHintModalOpen(false)}
                title="Close Hint"
              >
                <X size={18} />
              </button>
            </div>

            <div className="ai-hint-modal-body">
              {gettingHint ? (
                <div className="ai-hint-loading-state">
                  <RefreshCw size={24} className="spin-icon icon-ai-purple" />
                  <span>Analyzing code with Gemini AI...</span>
                </div>
              ) : hintError ? (
                <div className="alert-banner error" style={{ margin: 0 }}>
                  <AlertCircle size={18} />
                  <span>{hintError}</span>
                </div>
              ) : (
                <div className="ai-hint-content-box">
                  <MarkdownRenderer content={hintContent} />
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
