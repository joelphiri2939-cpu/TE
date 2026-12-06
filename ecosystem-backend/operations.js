'use strict';
// Ecosystem operations routes: all privileged writes are server-authorized.

const crypto = require('node:crypto');

module.exports = function registerOperations({ app, admin, db, authenticate, loadSchoolActor, writeAudit, asyncRoute }) {
  const ts = () => admin.firestore.FieldValue.serverTimestamp();
  const validId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);
  const manager = async (req, res, next) => {
    try {
      if (!validId(req.params.schoolId)) return res.status(400).json({error:'Invalid schoolId'});
      const u = await loadSchoolActor(req.auth.uid, req.params.schoolId);
      if (!['admin','headteacher'].includes(String(u.role || '').toLowerCase())) return res.status(403).json({error:'Manager permission required'});
      req.actor=u; next();
    } catch(e) { next(e); }
  };
  const staff = async (req,res,next) => {
    try {
      if (!validId(req.params.schoolId)) return res.status(400).json({error:'Invalid schoolId'});
      const u=await loadSchoolActor(req.auth.uid,req.params.schoolId);
      if (!['admin','headteacher','teacher'].includes(String(u.role||'').toLowerCase())) return res.status(403).json({error:'School staff required'});
      req.actor=u; next();
    } catch(e) { next(e); }
  };
  const schoolPath=(schoolId, collection, id='') => 'schools/'+schoolId+'/'+collection+(id?'/'+id:'');
  const minorAmount = v => Number.isSafeInteger(v) && v >= 0 && v <= 100000000000;
  const validDate = v => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [year, month, day] = v.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  };
  const expenseCategories = new Set(['salaries','teaching_materials','utilities','maintenance','transport','food','infrastructure','administration','other']);

  // Finance: all money values are integer minor units (ngwee for ZMW).
  app.post('/schools/:schoolId/expenses', authenticate, manager, asyncRoute(async(req,res)=>{
    const b=req.body||{};
    if(!validId(req.params.schoolId)||!expenseCategories.has(b.category)||!minorAmount(b.amountMinor)||b.amountMinor<=0||!validDate(b.date)||typeof b.description!=='string'||!b.description.trim()||b.description.length>2000) return res.status(400).json({error:'Invalid expense data'});
    const ref=db.collection(schoolPath(req.params.schoolId,'expenses')).doc();
    await ref.create({date:b.date,category:b.category,description:b.description.trim().slice(0,500),supplier:String(b.supplier||'').slice(0,200),amountMinor:b.amountMinor,currency:b.currency==='ZMW'?'ZMW':'ZMW',paymentMethod:String(b.paymentMethod||'').slice(0,40),receiptPath:null,status:'pending',enteredBy:req.auth.uid,approvedBy:null,createdAt:ts(),updatedAt:ts()});
    await writeAudit(req.params.schoolId,{action:'expense_submitted',recordId:ref.id,performedBy:req.auth.uid,amountMinor:b.amountMinor});
    res.status(201).json({id:ref.id,status:'pending'});
  }));
  app.patch('/schools/:schoolId/expenses/:expenseId/review',authenticate,manager,asyncRoute(async(req,res)=>{
    const {status,comment=''}=req.body||{};
    if(!['approved','rejected'].includes(status)) return res.status(400).json({error:'Invalid review status'});
    const ref=db.doc(schoolPath(req.params.schoolId,'expenses',req.params.expenseId));
    await db.runTransaction(async tx=>{const s=await tx.get(ref);if(!s.exists)throw Object.assign(new Error('Expense not found'),{status:404});if(s.data().status!=='pending')throw Object.assign(new Error('Only pending expenses can be reviewed'),{status:409});tx.update(ref,{status,reviewComment:String(comment).slice(0,1000),approvedBy:req.auth.uid,reviewedAt:ts(),updatedAt:ts()});});
    await writeAudit(req.params.schoolId,{action:'expense_'+status,recordId:ref.id,performedBy:req.auth.uid});
    res.json({id:ref.id,status});
  }));
  app.post('/schools/:schoolId/payroll-periods',authenticate,manager,asyncRoute(async(req,res)=>{
    const {periodId,periodStart,periodEnd,payments}=req.body||{};
    if(!validId(periodId)||!validDate(periodStart)||!validDate(periodEnd)||periodEnd<periodStart||!Array.isArray(payments)||payments.length>500) return res.status(400).json({error:'Invalid payroll period'});
    const batch=db.batch(), periodRef=db.doc(schoolPath(req.params.schoolId,'payrollPeriods',periodId));
    batch.create(periodRef,{periodId,periodStart,periodEnd,status:'draft',createdBy:req.auth.uid,createdAt:ts(),currency:'ZMW'});
    const seen=new Set();
    for(const p of payments){if(!p||!validId(p.teacherId)||seen.has(p.teacherId)||!minorAmount(p.basicMinor)||!minorAmount(p.allowancesMinor||0)||!minorAmount(p.deductionsMinor||0))return res.status(400).json({error:'Invalid or duplicate payroll entry'});seen.add(p.teacherId);const teacher=await db.doc(schoolPath(req.params.schoolId,'teachers',p.teacherId)).get();if(!teacher.exists||teacher.data().accountStatus==='revoked'||teacher.data().status==='inactive')return res.status(400).json({error:'Payroll teacher is not an active member of this school'});const ref=periodRef.collection('payments').doc(p.teacherId);const gross=p.basicMinor+(p.allowancesMinor||0),net=gross-(p.deductionsMinor||0);if(net<0)return res.status(400).json({error:'Deductions exceed gross pay'});batch.create(ref,{teacherId:p.teacherId,basicMinor:p.basicMinor,allowancesMinor:p.allowancesMinor||0,deductionsMinor:p.deductionsMinor||0,grossMinor:gross,netMinor:net,status:'unpaid',createdAt:ts()});}
    await batch.commit();await writeAudit(req.params.schoolId,{action:'payroll_period_created',periodId,performedBy:req.auth.uid,entries:payments.length});res.status(201).json({periodId,entries:payments.length,status:'draft'});
  }));
  app.patch('/schools/:schoolId/payroll-periods/:periodId/approve',authenticate,manager,asyncRoute(async(req,res)=>{
    const ref=db.doc(schoolPath(req.params.schoolId,'payrollPeriods',req.params.periodId));
    await db.runTransaction(async tx=>{const s=await tx.get(ref);if(!s.exists)throw Object.assign(new Error('Payroll period not found'),{status:404});if(s.data().status!=='draft')throw Object.assign(new Error('Only draft payroll can be approved'),{status:409});tx.update(ref,{status:'approved',approvedBy:req.auth.uid,approvedAt:ts()});});
    await writeAudit(req.params.schoolId,{action:'payroll_approved',periodId:req.params.periodId,performedBy:req.auth.uid});res.json({status:'approved'});
  }));
  app.patch('/schools/:schoolId/payroll-periods/:periodId/payments/:teacherId',authenticate,manager,asyncRoute(async(req,res)=>{
    const {status,paymentReference='',paymentMethod=''}=req.body||{};
    if(!['paid','partially_paid','unpaid'].includes(status))return res.status(400).json({error:'Invalid payment status'});
    const period=db.doc(schoolPath(req.params.schoolId,'payrollPeriods',req.params.periodId)), pay=period.collection('payments').doc(req.params.teacherId);
    await db.runTransaction(async tx=>{const [ps,ss]=await Promise.all([tx.get(period),tx.get(pay)]);if(!ps.exists||!ss.exists)throw Object.assign(new Error('Payroll record not found'),{status:404});if(ps.data().status!=='approved')throw Object.assign(new Error('Payroll must be approved first'),{status:409});tx.update(pay,{status,paymentReference:String(paymentReference).slice(0,120),paymentMethod:String(paymentMethod).slice(0,40),paidAt:status==='paid'?ts():null,updatedAt:ts()});});
    await writeAudit(req.params.schoolId,{action:'payroll_payment_'+status,periodId:req.params.periodId,targetUid:req.params.teacherId,performedBy:req.auth.uid});res.json({status});
  }));

  // Controlled class progression: preview is read-only; execution is reviewed and idempotent.
  app.post('/schools/:schoolId/promotion-batches/preview',authenticate,manager,asyncRoute(async(req,res)=>{
    const {fromYear,toYear,mappings}=req.body||{};
    if(!fromYear||!toYear||fromYear===toYear||!mappings||typeof mappings!=='object')return res.status(400).json({error:'fromYear, toYear and class mappings are required'});
    const students=await db.collection(schoolPath(req.params.schoolId,'students')).get();
    const preview=students.docs.map(d=>{const x=d.data();return {studentId:d.id,fromClassId:x.classId||null,toClassId:mappings[x.classId]||null,studentName:x.name||''};});
    res.json({fromYear,toYear,total:preview.length,unmapped:preview.filter(x=>!x.toClassId).length,preview});
  }));
  app.post('/schools/:schoolId/promotion-batches',authenticate,manager,asyncRoute(async(req,res)=>{
    const {batchId,fromYear,toYear,promotions}=req.body||{};
    if(!validId(batchId)||!fromYear||!toYear||!Array.isArray(promotions)||!promotions.length||promotions.length>5000)return res.status(400).json({error:'Invalid promotion batch'});
    const seen=new Set();for(const p of promotions){if(!validId(p.studentId)||!validId(p.toClassId)||seen.has(p.studentId))return res.status(400).json({error:'Invalid or duplicate student promotion'});seen.add(p.studentId);}
    const batchRef=db.doc(schoolPath(req.params.schoolId,'promotionBatches',batchId));
    let state=await batchRef.get();
    if(state.exists){const d=state.data();if(d.fromYear!==fromYear||d.toYear!==toYear||d.count!==promotions.length)return res.status(409).json({error:'Batch ID already exists with different details'});if(d.status==='completed')return res.json({batchId,status:'completed',processed:d.processed||d.count});}
    else{await batchRef.create({fromYear,toYear,status:'processing',createdBy:req.auth.uid,createdAt:ts(),count:promotions.length,processed:0});state=await batchRef.get();}
    let committed=Number((state.data()||{}).processed)||0;
    for(let i=committed;i<promotions.length;i+=200){
      const chunk=promotions.slice(i,i+200),refs=chunk.map(p=>db.doc(schoolPath(req.params.schoolId,'students',p.studentId)));
      const snaps=await db.getAll(...refs);
      for(let j=0;j<chunk.length;j++){if(!snaps[j].exists)throw Object.assign(new Error('Student not found: '+chunk[j].studentId),{status:404});const current=snaps[j].data().classId;if(current!==chunk[j].toClassId&&chunk[j].fromClassId&&current!==chunk[j].fromClassId)throw Object.assign(new Error('Student class changed since preview: '+chunk[j].studentId),{status:409});}
      const wb=db.batch();
      for(let j=0;j<chunk.length;j++){const p=chunk[j];wb.update(refs[j],{classId:p.toClassId,academicYear:toYear,updatedAt:ts()});const hist=db.collection(schoolPath(req.params.schoolId,'promotionHistory')).doc(batchId+'_'+p.studentId);wb.set(hist,{batchId,studentId:p.studentId,fromClassId:p.fromClassId||null,toClassId:p.toClassId,fromYear,toYear,performedBy:req.auth.uid,createdAt:ts()},{merge:true});}
      await wb.commit();committed+=chunk.length;await batchRef.update({processed:committed,status:'processing',updatedAt:ts()});
    }
    await batchRef.update({status:'completed',completedAt:ts(),processed:committed});
    await writeAudit(req.params.schoolId,{action:'promotion_batch_completed',batchId,performedBy:req.auth.uid,count:committed});
    res.status(201).json({batchId,status:'completed',processed:committed});
  }));
  // Teacher revocation is school-membership revocation, not global Auth deletion.
  app.post('/schools/:schoolId/teachers/:teacherId/revoke',authenticate,manager,asyncRoute(async(req,res)=>{
    const {reason}=req.body||{};if(typeof reason!=='string'||reason.trim().length<3)return res.status(400).json({error:'A revocation reason is required'});
    const teacherRef=db.doc(schoolPath(req.params.schoolId,'teachers',req.params.teacherId));
    const userRef=db.doc('users/'+req.params.teacherId);
    await db.runTransaction(async tx=>{const t=await tx.get(teacherRef);if(!t.exists)throw Object.assign(new Error('Teacher not found'),{status:404});tx.update(teacherRef,{accountStatus:'revoked',status:'inactive',assignedClasses:[],classes:[],revokedAt:ts(),revokedBy:req.auth.uid,revocationReason:reason.trim().slice(0,1000)});});
    await writeAudit(req.params.schoolId,{action:'teacher_membership_revoked',targetUid:req.params.teacherId,performedBy:req.auth.uid,reason:reason.trim().slice(0,1000)});
    res.json({teacherId:req.params.teacherId,membershipStatus:'revoked',note:'Global Firebase Auth account was not disabled'});
  }));

  // Homework lifecycle: assignment, one submission per student, teacher marking.
  app.post('/schools/:schoolId/assignments',authenticate,staff,asyncRoute(async(req,res)=>{
    const b=req.body||{};if(typeof b.classId!=='string'||typeof b.title!=='string'||!Array.isArray(b.questions)||!b.questions.length||b.questions.length>100)return res.status(400).json({error:'Invalid assignment'});
    if(String(req.actor.role).toLowerCase()==='teacher'){const tr=db.doc(schoolPath(req.params.schoolId,'teachers',req.auth.uid));const [tsnap,csnap]=await Promise.all([tr.get(),tr.collection('classes').doc(b.classId).get()]);const t=tsnap.data()||{};const assigned=Array.isArray(t.assignedClasses)?t.assignedClasses:Array.isArray(t.classes)?t.classes:[];if(!assigned.includes(b.classId))return res.status(403).json({error:'You are not assigned to this class'});}
    const ref=db.collection(schoolPath(req.params.schoolId,'assignments')).doc();
    await ref.create({classId:b.classId,subject:String(b.subject||'').slice(0,100),title:b.title.trim().slice(0,200),instructions:String(b.instructions||'').slice(0,5000),questions:b.questions,teacherId:req.auth.uid,maxMarks:Number(b.maxMarks)||0,dueAt:b.dueAt||null,status:'draft',version:1,createdAt:ts(),updatedAt:ts()});
    await writeAudit(req.params.schoolId,{action:'assignment_created',assignmentId:ref.id,performedBy:req.auth.uid,classId:b.classId});res.status(201).json({assignmentId:ref.id,status:'draft'});
  }));
  app.get('/schools/:schoolId/assignments',authenticate,staff,asyncRoute(async(req,res)=>{
    let q=db.collection(schoolPath(req.params.schoolId,'assignments'));
    if(String(req.actor.role).toLowerCase()==='teacher')q=q.where('teacherId','==',req.auth.uid);
    const s=await q.limit(200).get();res.json({assignments:s.docs.map(d=>({id:d.id,...d.data()}))});
  }));
  app.get('/schools/:schoolId/assignments/:assignmentId/submissions',authenticate,staff,asyncRoute(async(req,res)=>{
    const ref=db.doc(schoolPath(req.params.schoolId,'assignments',req.params.assignmentId));const a=await ref.get();
    if(!a.exists)return res.status(404).json({error:'Assignment not found'});
    if(a.data().teacherId!==req.auth.uid&&!['admin','headteacher'].includes(String(req.actor.role).toLowerCase()))return res.status(403).json({error:'Not assignment owner'});
    const s=await ref.collection('submissions').limit(500).get();res.json({submissions:s.docs.map(d=>({id:d.id,...d.data()}))});
  }));
  app.patch('/schools/:schoolId/assignments/:assignmentId/publish',authenticate,staff,asyncRoute(async(req,res)=>{
    const ref=db.doc(schoolPath(req.params.schoolId,'assignments',req.params.assignmentId));
    await db.runTransaction(async tx=>{const s=await tx.get(ref);if(!s.exists)throw Object.assign(new Error('Assignment not found'),{status:404});if(s.data().teacherId!==req.auth.uid&&!['admin','headteacher'].includes(String(req.actor.role).toLowerCase()))throw Object.assign(new Error('Not assignment owner'),{status:403});if(s.data().status!=='draft')throw Object.assign(new Error('Only drafts can be published'),{status:409});tx.update(ref,{status:'published',publishedAt:ts(),updatedAt:ts()});});
    await writeAudit(req.params.schoolId,{action:'assignment_published',assignmentId:req.params.assignmentId,performedBy:req.auth.uid});res.json({status:'published'});
  }));
  app.post('/schools/:schoolId/assignments/:assignmentId/submissions',authenticate,asyncRoute(async(req,res)=>{
    const studentId=req.auth.studentId;const answers=(req.body||{}).answers;if(req.auth.role!=='student'||req.auth.schoolId!==req.params.schoolId||!validId(studentId)||!answers||typeof answers!=='object')return res.status(403).json({error:'Verified student session required'});
    const ref=db.doc(schoolPath(req.params.schoolId,'assignments',req.params.assignmentId));
    const assignment=await ref.get();if(!assignment.exists||assignment.data().status!=='published')return res.status(404).json({error:'Assignment unavailable'});
    const student=await db.doc(schoolPath(req.params.schoolId,'students',studentId)).get();if(!student.exists||student.data().classId!==assignment.data().classId)return res.status(403).json({error:'Student is not in the assigned class'});
    const sub=ref.collection('submissions').doc(studentId);
    await sub.create({studentId,classId:assignment.data().classId,answers,assignmentVersion:assignment.data().version,status:'submitted',submittedAt:ts(),marksAwarded:null,feedback:null});
    await writeAudit(req.params.schoolId,{action:'homework_submitted',assignmentId:req.params.assignmentId,targetUid:studentId});res.status(201).json({status:'submitted'});
  }));
  app.patch('/schools/:schoolId/assignments/:assignmentId/submissions/:studentId/mark',authenticate,staff,asyncRoute(async(req,res)=>{
    const {marksAwarded,questionMarks,feedback}=req.body||{};if(!Number.isFinite(marksAwarded)||marksAwarded<0||!Array.isArray(questionMarks)||typeof feedback!=='string')return res.status(400).json({error:'Invalid marking data'});
    const assignmentRef=db.doc(schoolPath(req.params.schoolId,'assignments',req.params.assignmentId)), subRef=assignmentRef.collection('submissions').doc(req.params.studentId);
    const ownerSnap=await assignmentRef.get();if(!ownerSnap.exists)return res.status(404).json({error:'Assignment not found'});if(ownerSnap.data().teacherId!==req.auth.uid&&!['admin','headteacher'].includes(String(req.actor.role).toLowerCase()))return res.status(403).json({error:'You cannot mark this assignment'});
    await db.runTransaction(async tx=>{const [a,s]=await Promise.all([tx.get(assignmentRef),tx.get(subRef)]);if(!a.exists||!s.exists)throw Object.assign(new Error('Assignment or submission not found'),{status:404});if(s.data().status!=='submitted')throw Object.assign(new Error('Submission is not awaiting marking'),{status:409});if(marksAwarded>a.data().maxMarks)throw Object.assign(new Error('Marks exceed maximum'),{status:400});tx.update(subRef,{marksAwarded,questionMarks,feedback:feedback.slice(0,5000),status:'marked',markedBy:req.auth.uid,markedAt:ts()});});
    await writeAudit(req.params.schoolId,{action:'homework_marked',assignmentId:req.params.assignmentId,targetUid:req.params.studentId,performedBy:req.auth.uid,marksAwarded});res.json({status:'marked',marksAwarded});
  }));

  // Student-scoped reads use the verified custom-token claims, never a supplied student ID.
  app.get('/student-portal/assignments',authenticate,asyncRoute(async(req,res)=>{
    if(req.auth.role!=='student'||!req.auth.schoolId||!req.auth.studentId||!req.auth.classId)return res.status(403).json({error:'Verified student session required'});
    const snap=await db.collection(schoolPath(req.auth.schoolId,'assignments')).where('classId','==',req.auth.classId).where('status','==','published').limit(100).get();
    const items=snap.docs.map(d=>({id:d.id,...d.data()})).map(a=>({id:a.id,title:a.title,subject:a.subject,instructions:a.instructions,questions:a.questions,maxMarks:a.maxMarks,dueAt:a.dueAt,status:a.status}));
    res.json({assignments:items});
  }));
  app.get('/student-portal/assignments/:assignmentId/submission',authenticate,asyncRoute(async(req,res)=>{
    if(req.auth.role!=='student'||!req.auth.schoolId||!req.auth.studentId||!req.auth.classId)return res.status(403).json({error:'Verified student session required'});
    const assignment=db.doc(schoolPath(req.auth.schoolId,'assignments',req.params.assignmentId));
    const a=await assignment.get();if(!a.exists||a.data().classId!==req.auth.classId||a.data().status!=='published')return res.status(404).json({error:'Assignment unavailable'});
    const s=await assignment.collection('submissions').doc(req.auth.studentId).get();
    if(!s.exists)return res.json({submission:null});
    const d=s.data();res.json({submission:{answers:d.answers,status:d.status,submittedAt:d.submittedAt,marksAwarded:d.marksAwarded,feedback:d.feedback,questionMarks:d.questionMarks,markedAt:d.markedAt}});
  }));

  // Faculty profile fields extend the existing school teacher record.
  app.patch('/schools/:schoolId/teachers/:teacherId/profile',authenticate,manager,asyncRoute(async(req,res)=>{
    const allowed=['name','phone','email','tsNumber','position','subjects','qualifications','specialisations','employmentDate','emergencyContact','profilePictureURL'];const patch={};
    for(const key of allowed){if(req.body&&Object.prototype.hasOwnProperty.call(req.body,key)){const v=req.body[key];if(['subjects','qualifications','specialisations'].includes(key)){if(!Array.isArray(v)||v.length>30)return res.status(400).json({error:'Invalid '+key});patch[key]=v.map(x=>String(x).slice(0,120));}else if(typeof v==='string')patch[key]=v.trim().slice(0,500);else return res.status(400).json({error:'Invalid '+key});}}
    if(!Object.keys(patch).length)return res.status(400).json({error:'No profile fields supplied'});patch.updatedAt=ts();patch.updatedBy=req.auth.uid;
    await db.doc(schoolPath(req.params.schoolId,'teachers',req.params.teacherId)).update(patch);await writeAudit(req.params.schoolId,{action:'teacher_profile_updated',targetUid:req.params.teacherId,performedBy:req.auth.uid,fields:Object.keys(patch)});res.json({updated:true,fields:Object.keys(patch)});
  }));
  app.get('/schools/:schoolId/teachers',authenticate,manager,asyncRoute(async(req,res)=>{const s=await db.collection(schoolPath(req.params.schoolId,'teachers')).limit(500).get();res.json({teachers:s.docs.map(d=>({id:d.id,...d.data()}))});}));
  app.get('/schools/:schoolId/staff-attendance',authenticate,manager,asyncRoute(async(req,res)=>{const s=await db.collection(schoolPath(req.params.schoolId,'staffAttendance')).orderBy('date','desc').limit(500).get();res.json({records:s.docs.map(d=>({id:d.id,...d.data()}))});}));
  app.get('/schools/:schoolId/expenses',authenticate,manager,asyncRoute(async(req,res)=>{const s=await db.collection(schoolPath(req.params.schoolId,'expenses')).orderBy('date','desc').limit(500).get();res.json({expenses:s.docs.map(d=>({id:d.id,...d.data()}))});}));
  app.get('/schools/:schoolId/payroll-periods/:periodId',authenticate,manager,asyncRoute(async(req,res)=>{const ref=db.doc(schoolPath(req.params.schoolId,'payrollPeriods',req.params.periodId));const p=await ref.get();if(!p.exists)return res.status(404).json({error:'Payroll period not found'});const s=await ref.collection('payments').limit(500).get();res.json({period:{id:p.id,...p.data()},payments:s.docs.map(d=>({id:d.id,...d.data()}))});}));

  // Student PIN enrollment/reset is manager-only. Hashes use scrypt with per-student salt.
  app.post('/schools/:schoolId/students/:studentId/portal-pin',authenticate,manager,asyncRoute(async(req,res)=>{
    const {pin}=req.body||{};if(typeof pin!=='string'||!/^\d{6}$/.test(pin))return res.status(400).json({error:'PIN must contain exactly 6 digits'});
    const salt=crypto.randomBytes(16).toString('hex');const hash=crypto.scryptSync(pin,salt,64).toString('hex');
    await db.doc(schoolPath(req.params.schoolId,'students',req.params.studentId)).update({portalPinSalt:salt,portalPinHash:hash,portalPinUpdatedAt:ts()});
    await writeAudit(req.params.schoolId,{action:'student_portal_pin_set',targetUid:req.params.studentId,performedBy:req.auth.uid});
    res.json({updated:true});
  }));
    app.post('/student-portal/verify',asyncRoute(async(req,res)=>{
    const {schoolId,studentId,pin,studentName}=req.body||{};
    if(!validId(schoolId)||!validId(studentId)||typeof pin!=='string'||!/^\d{6}$/.test(pin)||typeof studentName!=='string'||!studentName.trim())return res.status(400).json({error:'Invalid credentials'});
    const attemptId=crypto.createHash('sha256').update(schoolId+'_'+studentId).digest('hex');const attemptRef=db.doc('studentPortalAttempts/'+attemptId);
    let attemptAllowed=true;
    await db.runTransaction(async tx=>{
      const attempt=await tx.get(attemptRef);const state=attempt.exists?attempt.data():{};
      const nowMs=Date.now();const blockedUntil=state.blockedUntil&&typeof state.blockedUntil.toMillis==='function'?state.blockedUntil.toMillis():0;
      if(blockedUntil>nowMs){attemptAllowed=false;return;}
      const failures=blockedUntil&&blockedUntil<=nowMs?0:(Number(state.failures)||0);
      if(failures>=5){attemptAllowed=false;tx.set(attemptRef,{failures:5,blockedUntil:admin.firestore.Timestamp.fromMillis(nowMs+15*60*1000),updatedAt:ts()},{merge:true});return;}
      const next=failures+1;
      tx.set(attemptRef,{failures:next,blockedUntil:next>=5?admin.firestore.Timestamp.fromMillis(nowMs+15*60*1000):null,updatedAt:ts()},{merge:true});
    });
    if(!attemptAllowed)return res.status(429).json({error:'Too many attempts. Try again later.'});
    const studentRef=db.doc(schoolPath(schoolId,'students',studentId));const snap=await studentRef.get();const d=snap.data()||{};
    const salt=d.portalPinSalt,expected=d.portalPinHash;let ok=false;
    if(snap.exists&&validId(d.classId)&&String(d.name||'').trim().toLowerCase()===studentName.trim().toLowerCase()&&salt&&expected){const actual=crypto.scryptSync(pin,salt,64);const stored=Buffer.from(expected,'hex');ok=stored.length===actual.length&&crypto.timingSafeEqual(actual,stored);}
    if(!ok)return res.status(401).json({error:'Unable to verify student details'});
    await attemptRef.delete().catch(()=>{});
    const classId=d.classId;const token=await admin.auth().createCustomToken('student_'+schoolId+'_'+studentId,{role:'student',schoolId,studentId,classId});
    res.json({token,student:{studentId,name:d.name||'',classId}});
  }));
};
