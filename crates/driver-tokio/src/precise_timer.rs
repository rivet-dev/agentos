//! High-resolution one-shot deadlines on the process runtime.
//!
//! Tokio's timer wheel counts in whole milliseconds: it rounds every deadline
//! up to the next tick and parks its reactor with a millisecond `epoll_wait`
//! timeout, so a 1 ms sleep typically completes after about 2 ms. Guest-visible
//! sleeps and timeouts (`nanosleep`, `poll` timeouts, `setTimeout`) must track
//! native Linux, so they wait on this service instead.
//!
//! On Linux the service owns one `CLOCK_MONOTONIC` timerfd registered with the
//! shared runtime's reactor. The descriptor is armed one-shot for the earliest
//! pending deadline; when it fires, a single process-lifetime task wakes every
//! due waiter and re-arms for the next one. There is no extra thread, no
//! recurring timer, and no spinning, and the descriptor count is one per
//! process. Pending waiters are bounded by their owners: each is one parked
//! guest wait, kernel poll, or the JavaScript timer wheel's next deadline.
//!
//! Elsewhere, or if the timerfd cannot be created, waits fall back to Tokio's
//! millisecond timer.

use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Instant;

#[cfg(target_os = "linux")]
pub(crate) use linux::PreciseTimer;

/// Future returned by [`crate::DriverHandle::sleep_until_precise`].
///
/// Completes at the first poll at or after `deadline`. Dropping it before then
/// releases its registration.
#[must_use = "futures do nothing unless polled"]
pub struct PreciseSleep {
    deadline: Instant,
    inner: SleepInner,
}

enum SleepInner {
    #[cfg(target_os = "linux")]
    Precise {
        timer: std::sync::Arc<PreciseTimer>,
        id: Option<u64>,
    },
    /// Tokio's timer, created on first poll because callers may build the
    /// future outside the runtime context and move it into a task.
    Fallback(Option<Pin<Box<tokio::time::Sleep>>>),
}

impl PreciseSleep {
    #[cfg(target_os = "linux")]
    pub(crate) fn precise(timer: std::sync::Arc<PreciseTimer>, deadline: Instant) -> Self {
        Self {
            deadline,
            inner: SleepInner::Precise { timer, id: None },
        }
    }

    pub(crate) fn fallback(deadline: Instant) -> Self {
        Self {
            deadline,
            inner: SleepInner::Fallback(None),
        }
    }

    pub fn deadline(&self) -> Instant {
        self.deadline
    }
}

impl fmt::Debug for PreciseSleep {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PreciseSleep")
            .field("deadline", &self.deadline)
            .field("precise", &!matches!(self.inner, SleepInner::Fallback(_)))
            .finish()
    }
}

impl Future for PreciseSleep {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let this = self.get_mut();
        #[cfg(target_os = "linux")]
        if let SleepInner::Precise { timer, id } = &mut this.inner {
            if Instant::now() >= this.deadline {
                if let Some(id) = id.take() {
                    timer.deregister(id);
                }
                return Poll::Ready(());
            }
            match timer.register(*id, this.deadline, cx.waker()) {
                Ok(registered) => {
                    *id = Some(registered);
                    return Poll::Pending;
                }
                Err(()) => {
                    // The service failed after this wait started. It already
                    // logged the failure; finish on the millisecond timer.
                    *id = None;
                    this.inner = SleepInner::Fallback(None);
                }
            }
        }
        let deadline = this.deadline;
        match &mut this.inner {
            SleepInner::Fallback(sleep) => sleep
                .get_or_insert_with(|| {
                    Box::pin(tokio::time::sleep_until(tokio::time::Instant::from_std(
                        deadline,
                    )))
                })
                .as_mut()
                .poll(cx),
            #[cfg(target_os = "linux")]
            SleepInner::Precise { .. } => unreachable!("precise sleeps return above"),
        }
    }
}

impl Drop for PreciseSleep {
    fn drop(&mut self) {
        #[cfg(target_os = "linux")]
        if let SleepInner::Precise {
            timer,
            id: Some(id),
        } = &self.inner
        {
            timer.deregister(*id);
        }
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::cmp::Reverse;
    use std::collections::{BinaryHeap, HashMap};
    use std::os::fd::OwnedFd;
    use std::sync::{Arc, Mutex, MutexGuard};
    use std::task::Waker;
    use std::time::{Duration, Instant};

    use rustix::time::{
        timerfd_create, timerfd_settime, Itimerspec, TimerfdClockId, TimerfdFlags,
        TimerfdTimerFlags, Timespec,
    };
    use tokio::io::unix::AsyncFd;
    use tokio::io::Interest;

    use crate::{DriverHandle, TaskClass};

    /// Rebuild the deadline heap once cancelled entries outnumber live ones by
    /// this much, so cancellations cannot grow it without bound.
    const HEAP_COMPACTION_SLACK: usize = 64;

    pub(crate) struct PreciseTimer {
        state: Mutex<TimerState>,
        fd: AsyncFd<OwnedFd>,
    }

    impl std::fmt::Debug for PreciseTimer {
        fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            let state = self.lock();
            formatter
                .debug_struct("PreciseTimer")
                .field("pending", &state.waiters.len())
                .field("armed", &state.armed)
                .field("failed", &state.failed)
                .finish()
        }
    }

    #[derive(Default)]
    struct TimerState {
        next_id: u64,
        /// Min-heap of `(deadline, id)`. Entries whose id is no longer in
        /// `waiters` were cancelled and are skipped lazily.
        heap: BinaryHeap<Reverse<(Instant, u64)>>,
        waiters: HashMap<u64, (Instant, Waker)>,
        /// Deadline the timerfd is currently armed for, if any.
        armed: Option<Instant>,
        failed: bool,
    }

    impl PreciseTimer {
        /// Create the process timerfd and start its service task on the
        /// process scope, so no VM owns this permanent service.
        pub(crate) fn start(driver: &DriverHandle) -> Result<Arc<Self>, String> {
            let process = driver.process_scope();
            let fd = timerfd_create(
                TimerfdClockId::Monotonic,
                TimerfdFlags::NONBLOCK | TimerfdFlags::CLOEXEC,
            )
            .map_err(|error| format!("timerfd_create failed: {error}"))?;
            let fd = {
                let _runtime = process.tokio_handle().enter();
                // Deprecated only because a generic `AsRawFd` may report a
                // different or closed descriptor later. `OwnedFd` cannot, and
                // the safe constructor keeps this crate free of `unsafe`.
                #[allow(deprecated)]
                AsyncFd::with_interest(fd, Interest::READABLE)
                    .map_err(|error| format!("timerfd reactor registration failed: {error}"))?
            };
            let timer = Arc::new(Self {
                state: Mutex::new(TimerState::default()),
                fd,
            });
            let service = Arc::clone(&timer);
            process
                .spawn(TaskClass::Timer, async move { service.run().await })
                .map_err(|error| format!("timer service task admission failed: {error}"))?;
            Ok(timer)
        }

        /// Register or refresh a waiter. Returns its id, or `Err` once the
        /// service has failed and callers must use the fallback timer.
        pub(super) fn register(
            &self,
            id: Option<u64>,
            deadline: Instant,
            waker: &Waker,
        ) -> Result<u64, ()> {
            let mut state = self.lock();
            if state.failed {
                return Err(());
            }
            if let Some(id) = id {
                if let Some((_, stored)) = state.waiters.get_mut(&id) {
                    if !stored.will_wake(waker) {
                        stored.clone_from(waker);
                    }
                    return Ok(id);
                }
            }
            let id = state.next_id;
            state.next_id = state.next_id.wrapping_add(1);
            state.waiters.insert(id, (deadline, waker.clone()));
            state.heap.push(Reverse((deadline, id)));
            if state.armed.is_none_or(|armed| deadline < armed) {
                if let Err(error) = self.arm(&mut state, Some(deadline)) {
                    self.fail(state, &error);
                    return Err(());
                }
            }
            Ok(id)
        }

        pub(super) fn deregister(&self, id: u64) {
            let mut state = self.lock();
            if state.waiters.remove(&id).is_some() {
                Self::compact_if_needed(&mut state);
            }
        }

        async fn run(self: Arc<Self>) {
            loop {
                let mut ready = match self.fd.readable().await {
                    Ok(ready) => ready,
                    Err(error) => {
                        let state = self.lock();
                        self.fail(state, &format!("timerfd readiness failed: {error}"));
                        return;
                    }
                };
                let mut expirations = [0u8; 8];
                match ready.try_io(|fd| {
                    rustix::io::read(fd.get_ref(), &mut expirations).map_err(std::io::Error::from)
                }) {
                    Ok(Ok(_)) => {}
                    Ok(Err(error)) => {
                        let state = self.lock();
                        self.fail(state, &format!("timerfd read failed: {error}"));
                        return;
                    }
                    // Spurious readiness or a re-arm reset the expiration
                    // count; Tokio cleared readiness, so wait again.
                    Err(_would_block) => continue,
                }
                self.fire_due();
            }
        }

        fn fire_due(&self) {
            let mut due = Vec::new();
            let mut state = self.lock();
            let now = Instant::now();
            state.armed = None;
            while let Some(Reverse((deadline, id))) = state.heap.peek().copied() {
                if !state.waiters.contains_key(&id) {
                    state.heap.pop();
                    continue;
                }
                if deadline > now {
                    break;
                }
                state.heap.pop();
                if let Some((_, waker)) = state.waiters.remove(&id) {
                    due.push(waker);
                }
            }
            let next = state.heap.peek().map(|Reverse((deadline, _))| *deadline);
            if let Err(error) = self.arm(&mut state, next) {
                // `fail` wakes the remaining waiters; wake the due ones too.
                self.fail(state, &error);
            } else {
                drop(state);
            }
            for waker in due {
                waker.wake();
            }
        }

        /// Arm the timerfd for `deadline`, or disarm it for `None`. Called with
        /// the state lock held so `armed` always matches the descriptor.
        fn arm(&self, state: &mut TimerState, deadline: Option<Instant>) -> Result<(), String> {
            let value = match deadline {
                // A zero `it_value` disarms the timer, so an already-due
                // deadline is armed one nanosecond out instead.
                Some(deadline) => duration_timespec(
                    deadline
                        .saturating_duration_since(Instant::now())
                        .max(Duration::from_nanos(1)),
                ),
                None => Timespec {
                    tv_sec: 0,
                    tv_nsec: 0,
                },
            };
            timerfd_settime(
                self.fd.get_ref(),
                TimerfdTimerFlags::empty(),
                &Itimerspec {
                    it_interval: Timespec {
                        tv_sec: 0,
                        tv_nsec: 0,
                    },
                    it_value: value,
                },
            )
            .map_err(|error| format!("timerfd_settime failed: {error}"))?;
            state.armed = deadline;
            Ok(())
        }

        /// Latch failure and wake every waiter so it re-polls onto the
        /// fallback timer. Never leaves a waiter parked on a dead service.
        fn fail(&self, mut state: MutexGuard<'_, TimerState>, error: &str) {
            if !state.failed {
                eprintln!(
                    "ERR_AGENTOS_PRECISE_TIMER_FAILED: {error}; guest sleeps and timeouts fall back to the millisecond Tokio timer"
                );
            }
            state.failed = true;
            state.armed = None;
            state.heap.clear();
            let waiters = std::mem::take(&mut state.waiters);
            drop(state);
            for (_, (_, waker)) in waiters {
                waker.wake();
            }
        }

        fn compact_if_needed(state: &mut TimerState) {
            if state.heap.len() > state.waiters.len() * 2 + HEAP_COMPACTION_SLACK {
                state.heap = state
                    .waiters
                    .iter()
                    .map(|(id, (deadline, _))| Reverse((*deadline, *id)))
                    .collect();
            }
        }

        fn lock(&self) -> MutexGuard<'_, TimerState> {
            // The state holds no invariants a panicking holder can break
            // halfway, so a poisoned lock is still safe to use.
            self.state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        }

        #[cfg(test)]
        pub(crate) fn pending_waiters(&self) -> usize {
            self.lock().waiters.len()
        }
    }

    fn duration_timespec(duration: Duration) -> Timespec {
        Timespec {
            tv_sec: i64::try_from(duration.as_secs()).unwrap_or(i64::MAX),
            tv_nsec: i64::from(duration.subsec_nanos()),
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use std::time::{Duration, Instant};

    use crate::{DriverConfig, TokioDriver};

    fn driver() -> TokioDriver {
        TokioDriver::build(DriverConfig {
            worker_threads: 2,
            blocking_worker_threads: 1,
            ..DriverConfig::default()
        })
        .expect("build runtime")
    }

    #[test]
    fn sleeps_never_finish_before_their_deadline_and_release_registrations() {
        let runtime = driver();
        let handle = runtime.handle();
        runtime.block_on(async {
            // Mixed, out-of-order deadlines share one timerfd armed for the
            // earliest; each must still wait its full duration.
            let delays_us = [900_u64, 100, 2_500, 50, 1_000, 0, 300];
            let started = Instant::now();
            let waits = delays_us.map(|delay| {
                let deadline = started + Duration::from_micros(delay);
                let sleep = handle.sleep_until_precise(deadline);
                tokio::spawn(async move {
                    sleep.await;
                    Instant::now() >= deadline
                })
            });
            for wait in waits {
                assert!(wait.await.expect("sleep task"), "sleep finished early");
            }
        });
        let timer = handle
            .precise_timer
            .get()
            .and_then(Option::as_ref)
            .expect("Linux driver starts the precise timer");
        assert_eq!(timer.pending_waiters(), 0);

        // A cancelled sleep must release its registration.
        runtime.block_on(async {
            let cancelled = handle.sleep_until_precise(Instant::now() + Duration::from_secs(60));
            let timed_out = tokio::time::timeout(Duration::from_millis(1), cancelled).await;
            assert!(timed_out.is_err());
        });
        assert_eq!(timer.pending_waiters(), 0);
    }

    // Timing assertions flake under the CPU contention of a parallel test run.
    // The nightly timing lane sets AGENTOS_RUN_TIMING_TESTS=1 to enforce them.
    #[test]
    fn one_millisecond_sleeps_do_not_round_to_the_next_tokio_tick() {
        if std::env::var_os("AGENTOS_RUN_TIMING_TESTS").is_none() {
            eprintln!("skipping timing assertion; set AGENTOS_RUN_TIMING_TESTS=1");
            return;
        }
        let runtime = driver();
        let handle = runtime.handle();
        let mut samples = runtime.block_on(async {
            let mut samples = Vec::with_capacity(200);
            for _ in 0..200 {
                let started = Instant::now();
                handle
                    .sleep_until_precise(started + Duration::from_millis(1))
                    .await;
                samples.push(started.elapsed());
            }
            samples
        });
        samples.sort();
        let median = samples[samples.len() / 2];
        // Tokio's millisecond wheel yields about 2 ms here; native Linux about
        // 1.06 ms. The bound leaves room for a loaded runner.
        assert!(
            median < Duration::from_micros(1_500),
            "median 1 ms precise sleep took {median:?}"
        );
    }
}
