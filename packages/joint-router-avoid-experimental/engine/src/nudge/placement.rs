//! One-dimensional placement under separation constraints.
//!
//! Each variable wants to sit at a desired coordinate inside its own
//! `[min, max]` range while pairs of variables keep a gap between them:
//! `right - left >= gap`. This is the separation-constraint problem that
//! T. Dwyer, K. Marriott and P. J. Stuckey solve with their VPSC algorithm
//! ("Fast Node Overlap Removal", Graph Drawing 2005, LNCS 3843,
//! <https://doi.org/10.1007/11618058_15>) and that libavoid uses for nudging.
//!
//! This module does not run VPSC. The constraints handed to it always point
//! from a variable to a later one, so a single sweep in variable order
//! propagates them, and the result is built from two such sweeps:
//!
//! 1. Everything is pushed right just enough to satisfy the constraints,
//!    starting from the desired coordinates, then clamped back from the right.
//! 2. The mirror image: pushed left, then clamped back from the left.
//!
//! Both results satisfy every constraint, the set of solutions is convex, so
//! their mean satisfies them too, and it spreads a group of coinciding
//! variables evenly around the coordinate they share. It is linear in the
//! number of constraints. It is not the least-squares optimum VPSC finds,
//! which matters only when variables with different desired coordinates
//! compete for the same space.
//!
//! When the gaps do not fit between the bounds, the shrinkable ones are
//! scaled down, but only where they do not fit: on a chain of gaps that
//! overshoots a bound, and all of that chain alike. A tight spot therefore
//! costs the routes squeezed through it their spacing, evenly, and no other.

use crate::geometry::EPSILON;

/// How many times the gaps are fitted before those still in the way are
/// given up altogether.
const SCALE_ROUNDS: u32 = 64;
/// Marks a variable whose lowest coordinate is its own bound.
const NO_SEPARATION: u32 = u32::MAX;

/// A coordinate to place.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Variable {
    /// Where the variable would like to be.
    pub desired: f64,
    /// Lowest coordinate it may take.
    pub min: f64,
    /// Highest coordinate it may take.
    pub max: f64,
}

/// Requires `right` to be at least `gap` above `left`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Separation {
    /// Index of the lower variable. Must be smaller than `right`.
    pub left: u32,
    /// Index of the upper variable.
    pub right: u32,
    /// Required distance.
    pub gap: f64,
    /// Whether the gap may be reduced when space runs out.
    pub shrinkable: bool,
}

/// Constraint indices grouped by one of their two variables.
struct Adjacency {
    offsets: Vec<u32>,
    separations: Vec<u32>,
}

impl Adjacency {
    fn new(variable_count: usize, separations: &[Separation], key: impl Fn(&Separation) -> u32) -> Self {
        let mut offsets = vec![0_u32; variable_count + 1];
        for separation in separations {
            offsets[key(separation) as usize + 1] += 1;
        }
        for index in 0..variable_count {
            offsets[index + 1] += offsets[index];
        }
        let mut cursors = offsets.clone();
        let mut grouped = vec![0_u32; separations.len()];
        for (index, separation) in separations.iter().enumerate() {
            let cursor = &mut cursors[key(separation) as usize];
            grouped[*cursor as usize] = u32::try_from(index).unwrap_or(u32::MAX);
            *cursor += 1;
        }
        Self { offsets, separations: grouped }
    }

    fn of(&self, variable: usize) -> &[u32] {
        &self.separations[self.offsets[variable] as usize..self.offsets[variable + 1] as usize]
    }
}

/// Disjoint sets of the numbers below a count, each set named by its
/// smallest member.
pub(super) struct Groups {
    parents: Vec<u32>,
}

impl Groups {
    pub(super) fn new(count: usize) -> Self {
        Self { parents: (0..u32::try_from(count).unwrap_or(u32::MAX)).collect() }
    }

    pub(super) fn find(&mut self, variable: u32) -> u32 {
        let mut root = variable;
        while self.parents[root as usize] != root {
            root = self.parents[root as usize];
        }
        let mut current = variable;
        while self.parents[current as usize] != root {
            current = std::mem::replace(&mut self.parents[current as usize], root);
        }
        root
    }

    pub(super) fn union(&mut self, a: u32, b: u32) {
        let (a, b) = (self.find(a), self.find(b));
        if a != b {
            self.parents[a.max(b) as usize] = a.min(b);
        }
    }
}

/// Buffers of [`Problem::shrink_factors`].
struct Scratch {
    lowest: Vec<f64>,
    held_by: Vec<u32>,
    /// Per separation, the factor its gap is to be scaled by.
    factors: Vec<f64>,
    /// The shrinkable separations on the chain being looked at.
    chain: Vec<u32>,
    /// Their gaps; sorted by [`common_width`].
    widths: Vec<f64>,
}

/// The width that gaps of the given `widths` have to be cut down to for
/// them to add up to `total`: gaps narrower than it keep their width. Sorts
/// `widths`.
fn common_width(widths: &mut [f64], total: f64) -> f64 {
    widths.sort_unstable_by(f64::total_cmp);
    let mut left = total.max(0.0);
    for (index, &width) in widths.iter().enumerate() {
        #[expect(clippy::cast_precision_loss, reason = "a count of gaps")]
        let share = left / (widths.len() - index) as f64;
        if width > share {
            return share;
        }
        left -= width;
    }
    f64::INFINITY
}

struct Problem<'a> {
    variables: &'a [Variable],
    separations: &'a [Separation],
    /// Scale applied to the gap of each separation; only those of the
    /// shrinkable ones ever leave `1.0`.
    scales: Vec<f64>,
    incoming: Adjacency,
    outgoing: Adjacency,
}

impl Problem<'_> {
    /// The gap the separation with the given index asks for now.
    fn gap(&self, index: u32) -> f64 {
        self.separations[index as usize].gap * self.scales[index as usize]
    }

    /// Raises every coordinate to its lower bound and above its lower
    /// neighbors, in increasing variable order.
    fn push_up(&self, coordinates: &mut [f64]) {
        for variable in 0..coordinates.len() {
            let mut coordinate = coordinates[variable].max(self.variables[variable].min);
            for &index in self.incoming.of(variable) {
                let separation = &self.separations[index as usize];
                coordinate = coordinate.max(coordinates[separation.left as usize] + self.gap(index));
            }
            coordinates[variable] = coordinate;
        }
    }

    /// The lowest coordinate every variable can take, and for each the
    /// separation that holds it there, [`NO_SEPARATION`] when that is its
    /// own lower bound.
    fn lowest(&self, lowest: &mut [f64], held_by: &mut [u32]) {
        for variable in 0..lowest.len() {
            let mut coordinate = self.variables[variable].min;
            let mut holder = NO_SEPARATION;
            for &index in self.incoming.of(variable) {
                let separation = &self.separations[index as usize];
                let pushed = lowest[separation.left as usize] + self.gap(index);
                if pushed > coordinate {
                    (coordinate, holder) = (pushed, index);
                }
            }
            (lowest[variable], held_by[variable]) = (coordinate, holder);
        }
    }

    /// Lowers every coordinate to its upper bound and below its upper
    /// neighbors, in decreasing variable order.
    fn push_down(&self, coordinates: &mut [f64]) {
        for variable in (0..coordinates.len()).rev() {
            let mut coordinate = coordinates[variable].min(self.variables[variable].max);
            for &index in self.outgoing.of(variable) {
                let separation = &self.separations[index as usize];
                coordinate = coordinate.min(coordinates[separation.right as usize] - self.gap(index));
            }
            coordinates[variable] = coordinate;
        }
    }

    /// Finds how much the gaps in the way have to shrink: for every
    /// variable pushed past its upper bound, the chain of separations that
    /// pushes it there is walked back, and the overshoot is taken out of
    /// the shrinkable gaps on it, the widest first: they are cut down to
    /// one common width, and gaps already narrower than that are left
    /// alone. Routes short of room thus end up evenly spaced, whatever
    /// earlier rounds took from some of them. `factors` holds, per
    /// separation, the smallest factor asked of it. Returns whether any gap
    /// has to shrink.
    fn shrink_factors(&self, scratch: &mut Scratch) -> bool {
        let Scratch { lowest, held_by, factors, chain, widths } = scratch;
        self.lowest(lowest, held_by);
        factors.fill(1.0);
        let mut is_any_shrunk = false;
        for variable in 0..lowest.len() {
            let overshoot = lowest[variable] - self.variables[variable].max;
            if overshoot <= EPSILON {
                continue;
            }
            chain.clear();
            let mut holder = held_by[variable];
            while let Some(separation) = self.separations.get(holder as usize) {
                if separation.shrinkable && self.gap(holder) > 0.0 {
                    chain.push(holder);
                }
                holder = held_by[separation.left as usize];
            }
            widths.clear();
            widths.extend(chain.iter().map(|&index| self.gap(index)));
            let shrinkable: f64 = widths.iter().sum();
            if shrinkable <= EPSILON {
                continue;
            }
            let width = common_width(widths, shrinkable - overshoot);
            for &index in chain.iter() {
                let factor = (width / self.gap(index)).min(1.0);
                factors[index as usize] = factors[index as usize].min(factor);
            }
            is_any_shrunk = true;
        }
        is_any_shrunk
    }

    /// Scales the shrinkable gaps that do not fit down to what does. A
    /// scale of zero always fits, because the caller guarantees the
    /// unshrinkable gaps hold at the current positions.
    ///
    /// Each round takes the overshoot out of the chains that are longest
    /// now. Shorter chains through the same gaps may then be the longest
    /// and still too long, so the rounds repeat; scales only ever go down,
    /// and the gaps still in the way after the last round are given up.
    fn fit_scales(&mut self) {
        let mut scratch = Scratch {
            lowest: vec![0.0; self.variables.len()],
            held_by: vec![NO_SEPARATION; self.variables.len()],
            factors: vec![1.0; self.separations.len()],
            chain: Vec::new(),
            widths: Vec::new(),
        };
        for round in 0..=SCALE_ROUNDS {
            if !self.shrink_factors(&mut scratch) {
                return;
            }
            for (scale, &factor) in self.scales.iter_mut().zip(&scratch.factors) {
                if factor < 1.0 {
                    *scale = if round == SCALE_ROUNDS { 0.0 } else { *scale * factor };
                }
            }
        }
    }
}

/// Places the variables. Every separation must have `left < right`, and the
/// unshrinkable ones must be satisfiable inside the bounds.
#[must_use]
pub fn place(variables: &[Variable], separations: &[Separation]) -> Vec<f64> {
    let count = variables.len();
    let mut problem = Problem {
        variables,
        separations,
        scales: vec![1.0; separations.len()],
        incoming: Adjacency::new(count, separations, |separation| separation.right),
        outgoing: Adjacency::new(count, separations, |separation| separation.left),
    };
    problem.fit_scales();

    let desired: Vec<f64> =
        variables.iter().map(|variable| variable.desired.clamp(variable.min, variable.max.max(variable.min))).collect();
    let mut raised = desired.clone();
    problem.push_up(&mut raised);
    problem.push_down(&mut raised);
    let mut lowered = desired;
    problem.push_down(&mut lowered);
    problem.push_up(&mut lowered);
    raised.iter().zip(&lowered).map(|(up, down)| f64::midpoint(*up, *down)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const FREE: (f64, f64) = (f64::NEG_INFINITY, f64::INFINITY);

    fn variables(desired: &[f64], (min, max): (f64, f64)) -> Vec<Variable> {
        desired.iter().map(|&desired| Variable { desired, min, max }).collect()
    }

    fn chain(count: u32, gap: f64) -> Vec<Separation> {
        (1..count).map(|right| Separation { left: right - 1, right, gap, shrinkable: true }).collect()
    }

    #[test]
    fn place_should_spread_coinciding_variables_around_their_coordinate() {
        let placed = place(&variables(&[100.0; 3], FREE), &chain(3, 5.0));
        assert_eq!(placed, vec![95.0, 100.0, 105.0]);
    }

    #[test]
    fn place_should_space_two_bundles_evenly_in_a_corridor_too_narrow_for_them() {
        // Three routes against one wall, three against the other, 12 apart:
        // six routes share the room, none lies on another.
        let mut bundles = variables(&[100.0; 3], (100.0, 112.0));
        bundles.extend(variables(&[112.0; 3], (100.0, 112.0)));
        let placed = place(&bundles, &chain(6, 10.0));
        for (index, coordinate) in placed.iter().enumerate() {
            #[expect(clippy::cast_precision_loss, reason = "a small index")]
            let expected = 100.0 + 2.4 * index as f64;
            assert!((coordinate - expected).abs() < 1e-6, "{placed:?}");
        }
    }

    #[test]
    fn place_should_keep_the_gaps_of_a_bundle_that_has_room_next_to_one_that_has_not() {
        // The first three are squeezed into 4; the other two, further on
        // and free, keep their distance.
        let mut all = variables(&[100.0; 3], (100.0, 104.0));
        all.extend(variables(&[200.0; 2], FREE));
        let placed = place(&all, &chain(5, 10.0));
        assert!((placed[1] - placed[0] - 2.0).abs() < 1e-6 && (placed[2] - placed[1] - 2.0).abs() < 1e-6, "{placed:?}");
        assert!((placed[4] - placed[3] - 10.0).abs() < 1e-6, "{placed:?}");
    }

    #[test]
    fn common_width_should_cut_only_the_widest_gaps() {
        assert_eq!(common_width(&mut [10.0, 2.0, 10.0], 12.0), 5.0);
        assert_eq!(common_width(&mut [10.0, 10.0], 0.0), 0.0);
        assert_eq!(common_width(&mut [1.0, 2.0], 3.0), f64::INFINITY);
    }

    #[test]
    fn place_should_push_away_from_a_bound() {
        let placed = place(&variables(&[100.0; 3], (100.0, f64::INFINITY)), &chain(3, 5.0));
        assert_eq!(placed, vec![100.0, 105.0, 110.0]);
    }

    #[test]
    fn place_should_shrink_gaps_that_do_not_fit() {
        let placed = place(&variables(&[100.0; 4], (100.0, 110.0)), &chain(4, 5.0));
        let evenly_spread =
            placed.iter().zip([100.0, 103.333_333, 106.666_666, 110.0]).all(|(a, b)| (a - b).abs() < 1e-4);
        assert!(evenly_spread, "{placed:?}");
    }

    #[test]
    fn place_should_leave_unconstrained_variables_at_their_desired_coordinate() {
        let placed = place(&variables(&[10.0, 250.0], FREE), &[]);
        assert_eq!(placed, vec![10.0, 250.0]);
    }

    #[test]
    fn place_should_keep_a_group_with_room_at_full_gap_next_to_a_tight_one() {
        let mut all = variables(&[100.0; 2], (100.0, 102.0));
        all.extend(variables(&[500.0; 2], FREE));
        let separations = [
            Separation { left: 0, right: 1, gap: 5.0, shrinkable: true },
            Separation { left: 2, right: 3, gap: 5.0, shrinkable: true },
        ];
        let placed = place(&all, &separations);
        assert_eq!(placed[3] - placed[2], 5.0);
        assert!((placed[1] - placed[0] - 2.0).abs() < 1e-4, "{placed:?}");
    }
}
