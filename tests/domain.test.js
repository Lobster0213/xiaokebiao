const test = require("node:test");
const assert = require("node:assert/strict");
const domain = require("../app-domain.js");

function legacyData() {
  return {
    version: "0.6.0",
    teacherProfile: { name: "林老師", subjects: [] },
    students: [{
      id: "student_1",
      name: "測試學生",
      subject: "數學",
      billingType: "package",
      totalLessons: 10,
      usedLessons: 4,
      pricePerLesson: 800,
      defaultDuration: 60,
    }],
    lessons: [{
      id: "lesson_1",
      studentId: "student_1",
      subject: "數學",
      date: "2026-08-06",
      startTime: "20:00",
      endTime: "21:00",
      mode: "inPerson",
      status: "scheduled",
    }],
    lessonRecords: [],
  };
}

test("legacy data migrates idempotently to v0.8.4 without changing the storage key model", () => {
  const first = domain.normalizeData(legacyData(), { now: "2026-07-31T00:00:00.000Z" });
  assert.equal(first.dataVersion, 10);
  assert.equal(first.version, "0.8.4");
  assert.equal(first.lessons[0].lessonType, "formal");
  assert.equal(first.lessons[0].deletedAt, null);
  assert.deepEqual(first.students[0].subjects, ["數學"]);
  assert.equal(first.students[0].defaultSubject, "數學");
  assert.equal(first.lessons[0].autoCompletedAt, null);
  assert.equal(first.settings.hasCompletedOnboarding, true);
  assert.equal(first.settings.onboardingCurrentStep, 1);
  assert.deepEqual(first.settings.deductionPolicy, {
    completed: true,
    studentLeave: true,
    absent: true,
    teacherLeave: false,
    cancelled: false,
    rescheduled: false,
    skipped: false,
  });
  assert.deepEqual(first.students[0].deductionPolicy, {
    inheritTeacherPolicy: true,
    studentLeave: true,
    absent: true,
  });
  assert.deepEqual(first.batchOperations, []);
  assert.deepEqual(first.settings.notifications.inbox, []);
  assert.equal(domain.creditBalance(first, "student_1"), 6);

  const second = domain.normalizeData(first, { now: "2026-08-01T00:00:00.000Z" });
  assert.equal(second.lessonCreditTransactions.length, first.lessonCreditTransactions.length);
  assert.deepEqual(second.settings.deductionPolicy, first.settings.deductionPolicy);
  assert.deepEqual(second.students[0].deductionPolicy, first.students[0].deductionPolicy);
  assert.equal(domain.creditBalance(second, "student_1"), 6);
});

test("billing includes both dates and returns exact minutes for completed lessons of one student", () => {
  const { lessons: [base] } = legacyData();
  const lessons = [
    { ...base, id: "last", date: "2026-09-01", startTime: "09:00", endTime: "09:50", status: "completed" },
    { ...base, id: "same_day", date: "2026-08-31", status: "completed" },
    { ...base, id: "record_only", date: "2026-08-31", startTime: "09:00", endTime: "10:30" },
    { ...base, id: "other_student", date: "2026-08-31", studentId: "student_2", status: "completed" },
    { ...base, id: "deleted", date: "2026-08-31", status: "completed", deletedAt: "2026-09-01" },
    { ...base, id: "before_start", date: "2026-08-30", status: "completed" },
    { ...base, id: "after_end", date: "2026-09-02", status: "completed" },
    { ...base, id: "leave", date: "2026-08-31", status: "completed" },
    { ...base, id: "scheduled", date: "2026-09-01" },
    { ...base, id: "cancelled", date: "2026-09-01", status: "cancelled" },
    { ...base, id: "rescheduled", date: "2026-09-01", status: "rescheduled" },
  ];
  const lessonRecords = [
    { lessonId: "record_only", status: "completed", deductLesson: false },
    { lessonId: "leave", status: "studentLeave", deductLesson: true },
    { lessonId: "scheduled", status: "completed", deletedAt: "2026-09-01" },
  ];
  const data = { lessons, lessonRecords };
  const range = { studentId: "student_1", startDate: "2026-08-31", endDate: "2026-09-01" };

  assert.deepEqual(domain.studentBillingLessons(data, range), [
    { date: "2026-08-31", minutes: 90 },
    { date: "2026-08-31", minutes: 60 },
    { date: "2026-09-01", minutes: 50 },
  ]);
  assert.deepEqual(domain.studentBillingLessons(data, { ...range, startDate: range.endDate }), [
    { date: "2026-09-01", minutes: 50 },
  ]);
  assert.deepEqual(domain.studentBillingLessons(data, { ...range, studentId: "unknown" }), []);
  assert.throws(() => domain.studentBillingLessons(data, { ...range, startDate: "2026-02-30" }), /請選擇/);
  assert.throws(() => domain.studentBillingLessons(data, { ...range, startDate: "2026-09-02" }), /開始日期/);
});

test("notification inbox migration is bounded, sanitized, and idempotent", () => {
  const payload = legacyData();
  payload.settings = {
    notifications: {
      inbox: Array.from({ length: 55 }, (_, index) => ({
        id: `notice_${index}`,
        type: index % 2 ? "credit" : "unknown",
        title: `通知 ${index}`,
        body: "內容",
        createdAt: "2026-08-13T08:00:00.000Z",
        readAt: index === 0 ? "2026-08-13T09:00:00.000Z" : null,
        balance: index % 3,
      })),
    },
  };
  payload.settings.notifications.inbox.push({ id: "notice_0", title: "重複通知" });

  const first = domain.normalizeData(payload);
  assert.equal(first.settings.notifications.inbox.length, 50);
  assert.equal(first.settings.notifications.inbox[0].type, "info");
  assert.equal(first.settings.notifications.inbox[0].balance, 0);
  assert.equal(first.settings.notifications.inbox[2].balance, null);
  assert.equal(first.settings.notifications.inbox.filter(item => item.id === "notice_0").length, 1);

  const second = domain.normalizeData(first);
  assert.deepEqual(second.settings.notifications.inbox, first.settings.notifications.inbox);
});

test("credit reminders fire once at one and zero, then reset after credits are replenished", () => {
  let transition = domain.creditReminderTransition(null, 2);
  assert.equal(transition.shouldNotify, false);

  transition = domain.creditReminderTransition(transition.state, 1);
  assert.equal(transition.shouldNotify, true);
  transition.state.notifiedLevels.push(1);
  transition = domain.creditReminderTransition(transition.state, 1);
  assert.equal(transition.shouldNotify, false);

  transition = domain.creditReminderTransition(transition.state, 0);
  assert.equal(transition.shouldNotify, true);
  transition.state.notifiedLevels.push(0);
  transition = domain.creditReminderTransition(transition.state, 0);
  assert.equal(transition.shouldNotify, false);

  transition = domain.creditReminderTransition(transition.state, 1);
  assert.equal(transition.shouldNotify, false);
  assert.deepEqual(transition.state.notifiedLevels, [1]);
  transition = domain.creditReminderTransition(transition.state, 4);
  assert.deepEqual(transition.state.notifiedLevels, []);
  transition = domain.creditReminderTransition(transition.state, 1);
  assert.equal(transition.shouldNotify, true);
});

test("unsafe imported identifiers are rejected before reaching innerHTML", () => {
  const payload = legacyData();
  payload.students[0].id = "\"><svg onload=alert(1)>";
  assert.throws(() => domain.normalizeData(payload), /ID 格式不安全/);
});

test("orphaned imported credit transactions are rejected", () => {
  const payload = legacyData();
  payload.lessonCreditTransactions = [{
    id: "credit_orphan",
    studentId: "student_1",
    type: "deduction",
    amount: -1,
    relatedLessonId: "lesson_missing",
  }];
  assert.throws(() => domain.normalizeData(payload), /參照的課程不存在/);
});

test("eight weekly lessons cross August into September", () => {
  const plan = domain.planRecurrence({
    startDate: "2026-08-06",
    weekdays: [4],
    targetCount: 8,
    baseLesson: { startTime: "20:00", endTime: "21:00" },
  }, []);
  assert.deepEqual(plan.accepted.map(item => item.date), [
    "2026-08-06", "2026-08-13", "2026-08-20", "2026-08-27",
    "2026-09-03", "2026-09-10", "2026-09-17", "2026-09-24",
  ]);
});

test("weekly lessons cross December into the next year", () => {
  const plan = domain.planRecurrence({
    startDate: "2026-12-17",
    weekdays: [4],
    targetCount: 4,
    baseLesson: { startTime: "20:00", endTime: "21:00" },
  }, []);
  assert.deepEqual(plan.accepted.map(item => item.date), [
    "2026-12-17", "2026-12-24", "2026-12-31", "2027-01-07",
  ]);
});

test("touching time boundaries do not conflict and overlapping ranges do", () => {
  const candidate = { date: "2026-09-10", startTime: "20:00", endTime: "21:00" };
  assert.equal(domain.findConflicts(candidate, [{
    id: "before",
    date: "2026-09-10",
    startTime: "19:00",
    endTime: "20:00",
    status: "scheduled",
  }]).length, 0);
  assert.equal(domain.findConflicts(candidate, [{
    id: "overlap",
    date: "2026-09-10",
    startTime: "20:30",
    endTime: "21:30",
    status: "scheduled",
  }]).length, 1);
  assert.equal(domain.findConflicts(candidate, [{
    id: "cancelled",
    date: "2026-09-10",
    startTime: "20:30",
    endTime: "21:30",
    status: "cancelled",
  }]).length, 0);
});

test("conflicted week is skipped and supplemented on the same weekday", () => {
  const plan = domain.planRecurrence({
    startDate: "2026-08-06",
    weekdays: [4],
    targetCount: 3,
    baseLesson: { startTime: "20:00", endTime: "21:00" },
  }, [{
    id: "existing",
    date: "2026-08-13",
    startTime: "20:30",
    endTime: "21:30",
    status: "scheduled",
  }], { autoSupplement: true, maxWeeks: 104 });
  assert.deepEqual(plan.accepted.map(item => item.date), ["2026-08-06", "2026-08-20", "2026-08-27"]);
  assert.equal(plan.skipped[0].candidate.date, "2026-08-13");
  assert.equal(plan.supplemented[0].date, "2026-08-27");
});

test("lesson deduction transaction is idempotent", () => {
  const data = domain.normalizeData(legacyData());
  const transaction = {
    id: "credit_lesson_1",
    studentId: "student_1",
    type: "deduction",
    amount: -1,
    reason: "完成課程",
    relatedLessonId: "lesson_1",
  };
  assert.equal(domain.addCreditTransaction(data, transaction).created, true);
  assert.equal(domain.addCreditTransaction(data, { ...transaction, id: "credit_duplicate" }).created, false);
});

test("completing and editing a lesson never deducts twice", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const input = {
    lessonId: "lesson_1",
    status: "completed",
    deductLesson: true,
    note: "",
    idFactory: prefix => `${prefix}_${++sequence}`,
    now: "2026-08-06T13:00:00.000Z",
  };
  domain.completeLessonTransaction(data, input);
  domain.completeLessonTransaction(data, input);
  assert.equal(domain.creditBalance(data, "student_1"), 5);
  assert.equal(data.lessonCreditTransactions.filter(item => item.type === "deduction").length, 1);
});

test("deleting a deducted lesson can restore credit and undo safely", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const idFactory = prefix => `${prefix}_${++sequence}`;
  domain.completeLessonTransaction(data, {
    lessonId: "lesson_1",
    status: "completed",
    deductLesson: true,
    idFactory,
  });
  assert.equal(domain.creditBalance(data, "student_1"), 5);
  domain.deleteLessonTransaction(data, { lessonId: "lesson_1", restoreCredit: true, idFactory });
  assert.equal(domain.creditBalance(data, "student_1"), 6);
  assert.ok(data.lessons[0].deletedAt);
  domain.restoreLessonTransaction(data, { lessonId: "lesson_1" });
  assert.equal(domain.creditBalance(data, "student_1"), 5);
  assert.equal(data.lessons[0].deletedAt, null);
});

test("trial lesson records never deduct formal credits by default", () => {
  const source = legacyData();
  source.lessons.push({
    id: "trial_1",
    studentId: "",
    subject: "英文試教",
    lessonType: "trial",
    trial: { name: "新同學", result: "pending" },
    date: "2026-08-07",
    startTime: "19:00",
    endTime: "20:00",
    status: "scheduled",
  });
  const data = domain.normalizeData(source);
  let sequence = 0;
  domain.completeLessonTransaction(data, {
    lessonId: "trial_1",
    status: "completed",
    deductLesson: true,
    idFactory: prefix => `${prefix}_trial_${++sequence}`,
  });
  assert.equal(data.lessonRecords.find(item => item.lessonId === "trial_1").deductLesson, false);
  assert.equal(domain.creditBalance(data, "student_1"), 6);
  assert.doesNotThrow(() => domain.normalizeData(data));
});

test("clearing demo data preserves independently created data", () => {
  const source = legacyData();
  source.students[0].isDemoData = true;
  source.lessons[0].isDemoData = true;
  source.students.push({
    id: "student_user",
    name: "自建學生",
    subject: "英文",
    billingType: "perLesson",
  });
  source.lessons.push({
    id: "lesson_user",
    studentId: "student_user",
    subject: "英文",
    date: "2026-08-09",
    startTime: "10:00",
    endTime: "11:00",
    status: "scheduled",
    isDemoData: false,
  });
  const data = domain.normalizeData(source);
  domain.removeDemoData(data);
  assert.deepEqual(data.students.map(item => item.id), ["student_user"]);
  assert.deepEqual(data.lessons.map(item => item.id), ["lesson_user"]);
});

test("CSV formula starters are exported as text", () => {
  assert.equal(domain.sanitizeCsvCell("=1+1"), "\"\t=1+1\"");
  assert.equal(domain.sanitizeCsvCell("一般文字"), "\"一般文字\"");
});

test("duration normalization accepts presets and valid custom values", () => {
  assert.equal(domain.normalizeDuration(180), 180);
  assert.equal(domain.normalizeDuration(75), 75);
  assert.equal(domain.normalizeDuration(14), 60);
  assert.equal(domain.normalizeDuration(361), 60);
});

test("multi-subject migration trims, de-duplicates and preserves the default", () => {
  const source = legacyData();
  source.students[0].subjects = [" 英文 ", "數學", "英文"];
  source.students[0].defaultSubject = "英文";
  const data = domain.normalizeData(source);
  assert.deepEqual(data.students[0].subjects, ["數學", "英文"]);
  assert.equal(data.students[0].defaultSubject, "英文");
  assert.equal(data.lessons[0].subject, "數學");
});

test("scheduled formal lesson auto-completes and deducts exactly once", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const options = { now: "2026-08-07T00:00:00.000Z", idFactory: prefix => `${prefix}_auto_${++sequence}` };
  const first = domain.autoCompleteOverdueLessons(data, options);
  const second = domain.autoCompleteOverdueLessons(data, options);
  assert.equal(first.completedCount, 1);
  assert.equal(second.completedCount, 0);
  assert.equal(data.lessons[0].status, "completed");
  assert.equal(data.lessons[0].completionSource, "system");
  assert.equal(data.lessonRecords[0].autoCompleted, true);
  assert.equal(domain.creditBalance(data, "student_1"), 5);
  assert.equal(data.lessonCreditTransactions.filter(item => item.type === "deduction").length, 1);
});

test("lesson never auto-completes before its end time", () => {
  const data = domain.normalizeData(legacyData());
  const result = domain.autoCompleteOverdueLessons(data, {
    now: "2026-08-05T00:00:00.000Z",
    idFactory: prefix => `${prefix}_early`,
  });
  assert.equal(result.completedCount, 0);
  assert.equal(data.lessons[0].status, "scheduled");
  assert.equal(data.lessonRecords.length, 0);
});

test("zero-balance package lesson auto-completes without deduction or retroactive charge", () => {
  const source = legacyData();
  source.students[0].totalLessons = 4;
  source.students[0].usedLessons = 4;
  const data = domain.normalizeData(source);
  let sequence = 0;
  const result = domain.autoCompleteOverdueLessons(data, {
    now: "2026-08-07T00:00:00.000Z",
    idFactory: prefix => `${prefix}_zero_${++sequence}`,
  });
  assert.equal(result.completedCount, 1);
  assert.deepEqual(result.attentionStudentIds, ["student_1"]);
  assert.equal(data.lessonRecords[0].deductLesson, false);
  domain.addCreditTransaction(data, { id: "credit_later", studentId: "student_1", type: "purchase", amount: 4 });
  domain.autoCompleteOverdueLessons(data, { now: "2026-08-08T00:00:00.000Z", idFactory: prefix => `${prefix}_later_${++sequence}` });
  assert.equal(domain.creditBalance(data, "student_1"), 4);
  assert.equal(data.lessonCreditTransactions.filter(item => item.type === "deduction").length, 0);
});

test("in-progress, per-lesson and trial lessons auto-complete without invalid deductions", () => {
  const source = legacyData();
  source.lessons[0].status = "inProgress";
  source.students.push({ id: "student_per", name: "按次生", subject: "英文", billingType: "perLesson" });
  source.lessons.push({ id: "lesson_per", studentId: "student_per", subject: "英文", date: "2026-08-06", startTime: "18:00", endTime: "19:00", status: "scheduled" });
  source.lessons.push({ id: "lesson_trial_auto", studentId: "", subject: "試教", lessonType: "trial", trial: { name: "新生", result: "pending" }, date: "2026-08-06", startTime: "19:00", endTime: "20:00", status: "scheduled" });
  const data = domain.normalizeData(source);
  let sequence = 0;
  const result = domain.autoCompleteOverdueLessons(data, { now: "2026-08-07T00:00:00.000Z", idFactory: prefix => `${prefix}_mixed_${++sequence}` });
  assert.equal(result.completedCount, 3);
  assert.equal(data.lessonRecords.find(item => item.lessonId === "lesson_per").deductLesson, false);
  assert.equal(data.lessonRecords.find(item => item.lessonId === "lesson_trial_auto").deductLesson, false);
  assert.equal(data.lessons.find(item => item.id === "lesson_trial_auto").trial.result, "pending");
});

test("teacher correction reverses an automatic deduction with traceable ledger entries", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const idFactory = prefix => `${prefix}_correct_${++sequence}`;
  domain.autoCompleteOverdueLessons(data, { now: "2026-08-07T00:00:00.000Z", idFactory });
  domain.completeLessonTransaction(data, { lessonId: "lesson_1", status: "teacherLeave", deductLesson: false, completionSource: "teacher", idFactory, now: "2026-08-07T01:00:00.000Z" });
  assert.equal(domain.creditBalance(data, "student_1"), 6);
  assert.equal(data.lessons[0].autoCompletedAt, null);
  assert.equal(data.lessonRecords[0].autoCompleted, false);
  assert.equal(data.lessonCreditTransactions.filter(item => item.relatedLessonId === "lesson_1").length, 2);
});

test("student-leave correction restores credit and recalculated balance", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const idFactory = prefix => `${prefix}_leave_${++sequence}`;
  domain.autoCompleteOverdueLessons(data, { now: "2026-08-07T00:00:00.000Z", idFactory });
  domain.completeLessonTransaction(data, { lessonId: "lesson_1", status: "studentLeave", deductLesson: false, completionSource: "teacher", idFactory });
  assert.equal(domain.creditBalance(data, "student_1"), 6);
  assert.equal(data.lessonRecords[0].status, "studentLeave");
});

test("JSON round-trip and restart preserve auto-completion fields without repeating work", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const idFactory = prefix => `${prefix}_roundtrip_${++sequence}`;
  domain.autoCompleteOverdueLessons(data, { now: "2026-08-07T00:00:00.000Z", idFactory });
  const restored = domain.normalizeData(JSON.parse(JSON.stringify(data)), { now: "2026-08-08T00:00:00.000Z" });
  assert.ok(restored.lessons[0].autoCompletedAt);
  assert.equal(restored.lessons[0].completionSource, "system");
  assert.equal(restored.lessonRecords[0].autoCompleted, true);
  assert.equal(domain.autoCompleteOverdueLessons(restored, { now: "2026-08-08T00:00:00.000Z", idFactory }).completedCount, 0);
  assert.equal(restored.lessonCreditTransactions.filter(item => item.type === "deduction").length, 1);
});

test("rescheduling an auto-completed lesson restores credit and records history", () => {
  const data = domain.normalizeData(legacyData());
  let sequence = 0;
  const idFactory = prefix => `${prefix}_move_${++sequence}`;
  domain.autoCompleteOverdueLessons(data, { now: "2026-08-07T00:00:00.000Z", idFactory });
  domain.rescheduleLessonTransaction(data, {
    lessonId: "lesson_1", date: "2026-08-13", startTime: "20:00", endTime: "21:30", scope: "only", idFactory, now: "2026-08-07T02:00:00.000Z",
  });
  assert.equal(data.lessons[0].status, "scheduled");
  assert.equal(data.lessons[0].date, "2026-08-13");
  assert.equal(data.lessons[0].rescheduleHistory.length, 1);
  assert.equal(domain.creditBalance(data, "student_1"), 6);
});

test("series deletion supports later scope, credit restoration and exact batch undo", () => {
  const payload = legacyData();
  payload.lessons = [
    { ...payload.lessons[0], id: "series_1", date: "2026-08-06", recurrenceGroupId: "group_1", status: "completed", recordId: "record_1" },
    { ...payload.lessons[0], id: "series_2", date: "2026-08-13", recurrenceGroupId: "group_1" },
    { ...payload.lessons[0], id: "series_3", date: "2026-08-20", recurrenceGroupId: "group_1" },
    { ...payload.lessons[0], id: "other_1", date: "2026-08-20", recurrenceGroupId: "group_2" },
  ];
  payload.lessonRecords = [{
    id: "record_1", lessonId: "series_1", studentId: "student_1", status: "completed", deductLesson: true,
    recordedAt: "2026-08-06T13:00:00.000Z", updatedAt: "2026-08-06T13:00:00.000Z",
  }];
  payload.lessonCreditTransactions = [
    { id: "opening_1", studentId: "student_1", type: "purchase", amount: 10, createdAt: "2026-08-01T00:00:00.000Z" },
    { id: "deduction_1", studentId: "student_1", type: "deduction", amount: -1, relatedLessonId: "series_1", createdAt: "2026-08-06T13:00:00.000Z" },
  ];
  const data = domain.normalizeData(payload, { now: "2026-08-10T00:00:00.000Z" });
  let sequence = 0;
  const idFactory = prefix => `${prefix}_batch_${++sequence}`;
  const later = domain.batchDeleteLessons(data, {
    lessonId: "series_2", scope: "later", includeCompleted: false, restoreCredits: true,
    idFactory, now: "2026-08-10T00:00:00.000Z",
  });
  assert.equal(later.deletedCount, 2);
  assert.equal(data.lessons.find(item => item.id === "series_1").deletedAt, null);
  assert.ok(data.lessons.find(item => item.id === "series_2").deletedAt);
  assert.equal(data.lessons.find(item => item.id === "other_1").deletedAt, null);
  domain.undoBatchOperation(data, { batchOperationId: later.operation.id, now: "2026-08-10T00:00:07.000Z" });
  assert.equal(data.lessons.find(item => item.id === "series_2").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "series_3").deletedAt, null);

  const whole = domain.batchDeleteLessons(data, {
    lessonId: "series_2", scope: "series", includeCompleted: true, restoreCredits: true,
    idFactory, now: "2026-08-10T00:01:00.000Z",
  });
  assert.equal(whole.deletedCount, 3);
  assert.equal(whole.restoredCreditCount, 1);
  assert.equal(domain.creditBalance(data, "student_1"), 10);
  assert.equal(data.lessons.find(item => item.id === "other_1").deletedAt, null);
  domain.undoBatchOperation(data, { batchOperationId: whole.operation.id, now: "2026-08-10T00:01:07.000Z" });
  assert.equal(domain.creditBalance(data, "student_1"), 9);
  assert.ok(data.lessonCreditTransactions.find(item => item.type === "restoration" && item.relatedLessonId === "series_1").reversedAt);
});

test("batch undo expires after eight seconds", () => {
  const data = domain.normalizeData(legacyData(), { now: "2026-08-10T00:00:00.000Z" });
  const result = domain.batchDeleteLessons(data, {
    lessonId: "lesson_1", scope: "only", idFactory: prefix => `${prefix}_expiry`, now: "2026-08-10T00:00:00.000Z",
  });
  assert.throws(() => domain.undoBatchOperation(data, {
    batchOperationId: result.operation.id, now: "2026-08-10T00:00:09.000Z",
  }), /復原期限已過/);
});

test("series batch edit previews counts, skips conflicts and can undo only changed lessons", () => {
  const payload = legacyData();
  payload.lessons = [
    { ...payload.lessons[0], id: "edit_1", date: "2026-08-06", recurrenceGroupId: "edit_group" },
    { ...payload.lessons[0], id: "edit_2", date: "2026-08-13", recurrenceGroupId: "edit_group" },
    { ...payload.lessons[0], id: "edit_3", date: "2026-08-20", recurrenceGroupId: "edit_group" },
    { ...payload.lessons[0], id: "block_1", date: "2026-08-13", startTime: "19:30", endTime: "20:30", recurrenceGroupId: null },
  ];
  const data = domain.normalizeData(payload, { now: "2026-08-01T00:00:00.000Z" });
  const preview = domain.previewSeriesEdit(data, {
    lessonId: "edit_1", scope: "series", changes: { startTime: "19:30", duration: 60, subject: "物理", location: "老師家" }, conflictStrategy: "skip",
  });
  assert.equal(preview.targets.length, 3);
  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.accepted.length, 2);
  const result = domain.batchEditSeries(data, {
    lessonId: "edit_1", scope: "series", changes: { startTime: "19:30", duration: 60, subject: "物理", location: "老師家" }, conflictStrategy: "skip",
    idFactory: prefix => `${prefix}_edit`, now: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.updatedCount, 2);
  assert.equal(result.skippedCount, 1);
  assert.equal(data.lessons.find(item => item.id === "edit_1").subject, "物理");
  assert.equal(data.lessons.find(item => item.id === "edit_2").subject, "數學");
  domain.undoBatchOperation(data, { batchOperationId: result.operation.id, now: "2026-08-01T00:00:07.000Z" });
  assert.equal(data.lessons.find(item => item.id === "edit_1").subject, "數學");
  assert.equal(data.lessons.find(item => item.id === "edit_3").startTime, "20:00");
});

test("series batch edit can supplement a conflicted lesson within 104 weeks", () => {
  const payload = legacyData();
  payload.lessons = [
    { ...payload.lessons[0], id: "supp_1", date: "2026-08-06", recurrenceGroupId: "supp_group" },
    { ...payload.lessons[0], id: "supp_2", date: "2026-08-13", recurrenceGroupId: "supp_group" },
    { ...payload.lessons[0], id: "supp_block", date: "2026-08-13", recurrenceGroupId: null },
  ];
  const data = domain.normalizeData(payload, { now: "2026-08-01T00:00:00.000Z" });
  const result = domain.batchEditSeries(data, {
    lessonId: "supp_1", scope: "series", changes: { subject: "物理" }, conflictStrategy: "supplement",
    idFactory: prefix => `${prefix}_supp`, now: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.updatedCount, 2);
  assert.equal(result.supplementedCount, 1);
  assert.equal(data.lessons.find(item => item.id === "supp_2").date, "2026-08-20");
});

test("fixed series can pause a date range without auto completion or deduction and undo safely", () => {
  const payload = legacyData();
  payload.lessons = [
    { ...payload.lessons[0], id: "pause_1", date: "2026-08-06", recurrenceGroupId: "pause_group" },
    { ...payload.lessons[0], id: "pause_2", date: "2026-08-13", recurrenceGroupId: "pause_group" },
    { ...payload.lessons[0], id: "pause_3", date: "2026-08-20", recurrenceGroupId: "pause_group" },
    { ...payload.lessons[0], id: "pause_4", date: "2026-08-27", recurrenceGroupId: "pause_group" },
  ];
  const data = domain.normalizeData(payload, { now: "2026-08-01T00:00:00.000Z" });
  let sequence = 0;
  const result = domain.batchSkipSeries(data, {
    lessonId: "pause_2", scope: "series", startDate: "2026-08-13", endDate: "2026-08-20", supplement: true,
    reason: "暑假停課", idFactory: prefix => `${prefix}_pause_${++sequence}`, now: "2026-08-10T00:00:00.000Z",
  });
  assert.equal(result.skippedCount, 2);
  assert.equal(result.supplementedCount, 2);
  assert.equal(data.lessons.find(item => item.id === "pause_2").status, "skipped");
  const auto = domain.autoCompleteOverdueLessons(data, {
    idFactory: prefix => `${prefix}_auto_${++sequence}`, now: "2026-08-21T00:00:00.000Z",
  });
  assert.equal(auto.completed.some(item => item.lesson.id === "pause_2"), false);
  assert.equal(auto.completed.some(item => item.lesson.id === "pause_3"), false);
  domain.undoBatchOperation(data, { batchOperationId: result.operation.id, now: "2026-08-10T00:00:07.000Z" });
  assert.equal(data.lessons.find(item => item.id === "pause_2").status, "scheduled");
  assert.equal(data.lessons.filter(item => item.recurrenceGroupId === "pause_group").length, 4);
});

test("fixed series can add multiple lessons with the same recurrence group and undo the batch", () => {
  const payload = legacyData();
  payload.lessons = [
    { ...payload.lessons[0], id: "add_1", date: "2026-08-06", recurrenceGroupId: "add_group" },
    { ...payload.lessons[0], id: "add_2", date: "2026-08-13", recurrenceGroupId: "add_group" },
  ];
  const data = domain.normalizeData(payload, { now: "2026-08-01T00:00:00.000Z" });
  let sequence = 0;
  const preview = domain.previewAddSeriesLessons(data, { lessonId: "add_1", count: 4 });
  assert.deepEqual(preview.accepted.map(item => item.date), ["2026-08-20", "2026-08-27", "2026-09-03", "2026-09-10"]);
  const result = domain.addSeriesLessons(data, {
    lessonId: "add_1", count: 4, idFactory: prefix => `${prefix}_add_${++sequence}`, now: "2026-08-01T00:00:00.000Z",
  });
  assert.equal(result.addedCount, 4);
  assert.equal(data.lessons.filter(item => item.recurrenceGroupId === "add_group").length, 6);
  assert.ok(result.created.every(item => item.recurrenceGroupId === "add_group" && item.status === "scheduled"));
  domain.undoBatchOperation(data, { batchOperationId: result.operation.id, now: "2026-08-01T00:00:07.000Z" });
  assert.equal(data.lessons.filter(item => item.recurrenceGroupId === "add_group").length, 2);
});

test("teacher deduction policy and student override resolve independently", () => {
  const data = domain.normalizeData(legacyData(), { now: "2026-08-01T00:00:00.000Z" });
  data.settings.deductionPolicy = domain.normalizeTeacherDeductionPolicy({ studentLeave: false, absent: true });
  assert.equal(domain.deductionForStatus(data, "student_1", "studentLeave"), false);
  assert.equal(domain.deductionForStatus(data, "student_1", "absent"), true);
  data.students[0].deductionPolicy = domain.normalizeStudentDeductionPolicy({ inheritTeacherPolicy: false, studentLeave: true, absent: false });
  assert.equal(domain.deductionForStatus(data, "student_1", "studentLeave"), true);
  assert.equal(domain.deductionForStatus(data, "student_1", "absent"), false);
  assert.equal(domain.deductionForStatus(data, "student_1", "teacherLeave"), false);
  assert.equal(domain.deductionForStatus(data, "student_1", "cancelled"), false);
});

test("recent correction records system and teacher history and reconciles credit once", () => {
  const payload = legacyData();
  payload.lessons[0].date = "2026-08-06";
  payload.lessonCreditTransactions = [{ id: "opening_recent", studentId: "student_1", type: "purchase", amount: 6, createdAt: "2026-08-01T00:00:00.000Z" }];
  const data = domain.normalizeData(payload, { now: "2026-08-01T00:00:00.000Z" });
  let sequence = 0;
  domain.autoCompleteOverdueLessons(data, { idFactory: prefix => `${prefix}_recent_${++sequence}`, now: "2026-08-06T22:00:00.000Z" });
  assert.equal(domain.creditBalance(data, "student_1"), 5);
  const firstRecord = data.lessonRecords[0];
  assert.equal(firstRecord.history[0].changeSource, "system");
  domain.completeLessonTransaction(data, {
    lessonId: "lesson_1", status: "studentLeave", deductLesson: false, note: "事後修正",
    changeSource: "teacher", idFactory: prefix => `${prefix}_recent_${++sequence}`, now: "2026-08-07T00:00:00.000Z",
  });
  assert.equal(domain.creditBalance(data, "student_1"), 6);
  assert.equal(firstRecord.history.at(-1).changeSource, "teacher");
  assert.equal(firstRecord.history.at(-1).previousDeduction, true);
  assert.equal(firstRecord.history.at(-1).newDeduction, false);
  domain.completeLessonTransaction(data, {
    lessonId: "lesson_1", status: "studentLeave", deductLesson: false, note: "再次儲存",
    changeSource: "teacher", idFactory: prefix => `${prefix}_recent_${++sequence}`, now: "2026-08-07T00:01:00.000Z",
  });
  assert.equal(domain.creditBalance(data, "student_1"), 6);
  assert.equal(data.lessonCreditTransactions.filter(item => item.type === "restoration").length, 1);
});

function studentManagementData() {
  return domain.normalizeData({
    version: "0.8.3",
    teacherProfile: { name: "林老師", subjects: ["鋼琴"] },
    students: [
      {
        id: "student_target",
        name: "王小明",
        subject: "鋼琴",
        subjects: ["鋼琴", "樂理"],
        defaultSubject: "鋼琴",
        phone: "0912345678",
        contactNote: "以 LINE 聯絡",
        billingType: "package",
        totalLessons: 4,
        usedLessons: 1,
        notes: "保留備註",
      },
      {
        id: "student_other",
        name: "陳同學",
        subject: "鋼琴",
        billingType: "perLesson",
      },
    ],
    lessons: [
      {
        id: "lesson_completed",
        studentId: "student_target",
        subject: "鋼琴",
        date: "2026-09-01",
        startTime: "10:00",
        endTime: "11:00",
        mode: "inPerson",
        status: "completed",
        recurrenceGroupId: "series_target",
        recordId: "record_completed",
      },
      {
        id: "lesson_future_target",
        studentId: "student_target",
        subject: "樂理",
        date: "2026-10-01",
        startTime: "10:00",
        endTime: "11:00",
        mode: "inPerson",
        status: "scheduled",
        recurrenceGroupId: "series_shared_for_test",
      },
      {
        id: "lesson_cancelled_target",
        studentId: "student_target",
        subject: "鋼琴",
        date: "2026-10-02",
        startTime: "10:00",
        endTime: "11:00",
        mode: "inPerson",
        status: "cancelled",
        recurrenceGroupId: "series_target",
      },
      {
        id: "lesson_future_other",
        studentId: "student_other",
        subject: "鋼琴",
        date: "2026-10-03",
        startTime: "10:00",
        endTime: "11:00",
        mode: "inPerson",
        status: "scheduled",
        recurrenceGroupId: "series_shared_for_test",
      },
    ],
    lessonRecords: [{
      id: "record_completed",
      lessonId: "lesson_completed",
      studentId: "student_target",
      status: "completed",
      deductLesson: true,
      note: "歷史紀錄保留",
    }],
    lessonCreditTransactions: [
      { id: "credit_purchase", studentId: "student_target", type: "purchase", amount: 4, reason: "購買堂數" },
      { id: "credit_deduction", studentId: "student_target", type: "deduction", amount: -1, relatedLessonId: "lesson_completed", reason: "完成課程" },
    ],
    settings: domain.defaultSettings(true),
  }, { now: "2026-09-15T00:00:00.000Z" });
}

test("student archive and deletion fields migrate to dataVersion 10 idempotently", () => {
  const first = domain.normalizeData(legacyData(), { now: "2026-09-15T00:00:00.000Z" });
  assert.equal(first.dataVersion, 10);
  assert.equal(first.students[0].archivedAt, null);
  assert.equal(first.students[0].deletedAt, null);
  const second = domain.normalizeData(first, { now: "2026-09-16T00:00:00.000Z" });
  assert.equal(second.students[0].archivedAt, null);
  assert.equal(second.students[0].deletedAt, null);
  assert.equal(second.lessonCreditTransactions.length, first.lessonCreditTransactions.length);

  first.students[0].archivedAt = "2026-09-15T01:00:00.000Z";
  first.students[0].deletedAt = "2026-09-15T02:00:00.000Z";
  const restored = domain.normalizeData(JSON.parse(JSON.stringify(first)));
  assert.equal(restored.students[0].archivedAt, "2026-09-15T01:00:00.000Z");
  assert.equal(restored.students[0].deletedAt, "2026-09-15T02:00:00.000Z");
});

test("renaming keeps the same studentId and preserves credits, lessons, records, recurrence and contact fields", () => {
  const data = studentManagementData();
  const before = JSON.parse(JSON.stringify({
    lessons: data.lessons,
    lessonRecords: data.lessonRecords,
    lessonCreditTransactions: data.lessonCreditTransactions,
    student: data.students.find(item => item.id === "student_target"),
  }));
  const renamed = domain.renameStudent(data, {
    studentId: "student_target",
    name: "  王小華  ",
    now: "2026-09-15T01:00:00.000Z",
  });
  assert.equal(renamed.id, "student_target");
  assert.equal(renamed.name, "王小華");
  assert.equal(data.lessons[0].studentId, "student_target");
  assert.equal(data.lessons[0].recurrenceGroupId, "series_target");
  assert.deepEqual(data.lessons, before.lessons);
  assert.deepEqual(data.lessonRecords, before.lessonRecords);
  assert.deepEqual(data.lessonCreditTransactions, before.lessonCreditTransactions);
  assert.equal(renamed.phone, before.student.phone);
  assert.equal(renamed.contactNote, before.student.contactNote);
  assert.equal(renamed.notes, before.student.notes);
  assert.deepEqual(renamed.subjects, before.student.subjects);
  assert.throws(() => domain.renameStudent(data, { studentId: "student_target", name: "   " }), /請輸入姓名/);
  assert.throws(() => domain.renameStudent(data, { studentId: "student_target", name: "一".repeat(31) }), /30 個字/);
});

test("a student without any relation is soft-deleted and restored within eight seconds", () => {
  const data = studentManagementData();
  data.students.push({
    id: "student_empty",
    name: "誤新增學生",
    subject: "鋼琴",
    subjects: ["鋼琴"],
    defaultSubject: "鋼琴",
    billingType: "perLesson",
    archivedAt: null,
    deletedAt: null,
  });
  assert.equal(domain.canPermanentlyDeleteStudent(data, "student_empty"), true);
  const result = domain.softDeleteStudent(data, {
    studentId: "student_empty",
    idFactory: () => "batch_empty_delete",
    now: "2026-09-15T00:00:00.000Z",
  });
  assert.equal(result.deletedLessonCount, 0);
  assert.equal(data.students.find(item => item.id === "student_empty").deletedAt, "2026-09-15T00:00:00.000Z");
  const undo = domain.undoBatchOperation(data, {
    batchOperationId: result.operation.id,
    now: "2026-09-15T00:00:07.000Z",
  });
  assert.equal(undo.restoredStudentCount, 1);
  assert.equal(data.students.find(item => item.id === "student_empty").deletedAt, null);
});

test("students with history cannot be directly removed, while archive and restore retain history", () => {
  const data = studentManagementData();
  const balanceBefore = domain.creditBalance(data, "student_target");
  const beforeCounts = {
    lessons: data.lessons.length,
    records: data.lessonRecords.length,
    transactions: data.lessonCreditTransactions.length,
  };
  assert.equal(domain.canPermanentlyDeleteStudent(data, "student_target"), false);
  assert.throws(() => domain.softDeleteStudent(data, {
    studentId: "student_target",
    idFactory: () => "batch_forbidden",
    now: "2026-09-15T00:00:00.000Z",
  }), /封存或移除未來課程/);
  const archived = domain.archiveStudent(data, {
    studentId: "student_target",
    idFactory: () => "batch_student_archive",
    now: "2026-09-15T00:00:00.000Z",
  });
  assert.equal(archived.removedLessonCount, 1);
  assert.equal(archived.refundedCreditCount, 0);
  assert.ok(data.students.find(item => item.id === "student_target").archivedAt);
  assert.ok(data.lessons.find(item => item.id === "lesson_future_target").deletedAt);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_other").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_completed").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_cancelled_target").deletedAt, null);
  assert.equal(domain.creditBalance(data, "student_target"), balanceBefore);
  assert.equal(data.lessonRecords[0].deletedAt, null);
  assert.deepEqual([data.lessons.length, data.lessonRecords.length, data.lessonCreditTransactions.length], Object.values(beforeCounts));
  const transactionCountBeforeAutoComplete = data.lessonCreditTransactions.length;
  const completion = domain.autoCompleteOverdueLessons(data, {
    idFactory: prefix => `${prefix}_archive_check`,
    now: "2026-10-02T12:00:00.000Z",
  });
  assert.equal(completion.completed.some(item => item.lesson.id === "lesson_future_target"), false);
  assert.equal(data.lessonCreditTransactions.length, transactionCountBeforeAutoComplete);
  domain.restoreArchivedStudent(data, { studentId: "student_target", now: "2026-09-15T00:01:00.000Z" });
  assert.equal(data.students.find(item => item.id === "student_target").archivedAt, null);
  assert.ok(data.lessons.find(item => item.id === "lesson_future_target").deletedAt, "一般恢復不應重新排回舊課程");
});

test("archiving with a refund clears remaining credits, keeps the ledger, and undo reverses only that refund", () => {
  const data = studentManagementData();
  const balanceBefore = domain.creditBalance(data, "student_target");
  const transactionsBefore = data.lessonCreditTransactions.length;
  let sequence = 0;
  const archived = domain.archiveStudent(data, {
    studentId: "student_target",
    refundRemainingCredits: true,
    idFactory: prefix => `${prefix}_archive_refund_${++sequence}`,
    now: "2026-09-15T00:00:00.000Z",
  });

  assert.equal(archived.removedLessonCount, 1);
  assert.equal(archived.refundedCreditCount, balanceBefore);
  assert.equal(domain.creditBalance(data, "student_target"), 0);
  assert.ok(data.lessons.find(item => item.id === "lesson_future_target").deletedAt);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_other").deletedAt, null);
  assert.equal(data.lessonCreditTransactions.length, transactionsBefore + 1);
  const refund = data.lessonCreditTransactions.find(item => item.id === archived.operation.refundTransactionId);
  assert.equal(refund.type, "refund");
  assert.equal(refund.amount, -balanceBefore);
  assert.equal(refund.batchOperationId, archived.operation.id);
  assert.equal(refund.reason, "封存學生退費");

  const normalized = domain.normalizeData(JSON.parse(JSON.stringify(data)));
  assert.equal(normalized.batchOperations.find(item => item.id === archived.operation.id).refundTransactionId, refund.id);

  domain.undoBatchOperation(data, {
    batchOperationId: archived.operation.id,
    now: "2026-09-15T00:00:07.000Z",
  });
  assert.equal(domain.creditBalance(data, "student_target"), balanceBefore);
  assert.equal(data.students.find(item => item.id === "student_target").archivedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_target").deletedAt, null);
  assert.ok(refund.reversedAt);
});

test("an immediate archive undo restores the student and only that archive batch's future lessons", () => {
  const data = studentManagementData();
  const archived = domain.archiveStudent(data, {
    studentId: "student_target",
    idFactory: () => "batch_archive_undo",
    now: "2026-09-15T00:00:00.000Z",
  });
  const undo = domain.undoBatchOperation(data, {
    batchOperationId: archived.operation.id,
    now: "2026-09-15T00:00:07.000Z",
  });
  assert.equal(undo.restoredStudentCount, 1);
  assert.equal(data.students.find(item => item.id === "student_target").archivedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_target").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_other").deletedAt, null);
});

test("deleting a student removes only that student's future scheduled lessons and undo restores the exact batch", () => {
  const data = studentManagementData();
  const usedLessonsBefore = data.students.find(item => item.id === "student_target").usedLessons;
  const summary = domain.studentRelationSummary(data, "student_target", { now: "2026-09-15T00:00:00.000Z" });
  assert.equal(summary.futureLessonCount, 1);
  assert.equal(summary.completedLessonCount, 1);
  assert.equal(summary.creditTransactionCount, 2);
  const result = domain.softDeleteStudent(data, {
    studentId: "student_target",
    removeFutureLessons: true,
    idFactory: () => "batch_student_delete",
    now: "2026-09-15T00:00:00.000Z",
  });
  assert.equal(result.deletedLessonCount, 1);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_target").deletedAt, "2026-09-15T00:00:00.000Z");
  assert.equal(data.lessons.find(item => item.id === "lesson_future_other").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_completed").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_cancelled_target").deletedAt, null);
  assert.equal(data.lessonRecords[0].deletedAt, null);
  assert.equal(data.lessonCreditTransactions.length, 2);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_other").recurrenceGroupId, "series_shared_for_test");

  const normalizedWhileDeleted = domain.normalizeData(JSON.parse(JSON.stringify(data)));
  assert.equal(normalizedWhileDeleted.lessonRecords[0].studentId, "student_target");
  assert.equal(normalizedWhileDeleted.lessonCreditTransactions[0].studentId, "student_target");

  domain.undoBatchOperation(data, {
    batchOperationId: result.operation.id,
    now: "2026-09-15T00:00:07.000Z",
  });
  assert.equal(data.students.find(item => item.id === "student_target").deletedAt, null);
  assert.equal(data.students.find(item => item.id === "student_target").usedLessons, usedLessonsBefore);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_target").deletedAt, null);
  assert.equal(data.lessons.find(item => item.id === "lesson_future_other").deletedAt, null);
});
