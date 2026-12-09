//! A uniform bucket grid over rectangles, for the "which obstacles are near
//! this point or segment" questions asked all over the router.
//!
//! Diagram nodes are of similar size and spread fairly evenly, which is the
//! case where a flat bucket grid is as fast as a tree and much simpler. See
//! J. L. Bentley, J. H. Friedman, "Data Structures for Range Searching", ACM
//! Computing Surveys 11(4), 1979, <https://doi.org/10.1145/356789.356797>.

use crate::geometry::Rect;

const MAX_BUCKETS_PER_AXIS: usize = 256;

/// An immutable index over a slice of rectangles, referring to them by
/// their position in that slice.
#[derive(Clone, Debug, Default)]
pub struct SpatialIndex {
    rects: Vec<Rect>,
    bounds: Rect,
    columns: usize,
    rows: usize,
    /// Start of every bucket's run in `items`, plus one final end offset.
    offsets: Vec<u32>,
    items: Vec<u32>,
}

impl SpatialIndex {
    /// Builds the index.
    #[must_use]
    pub fn build(rects: &[Rect]) -> Self {
        let Some(first) = rects.first() else { return Self::default() };
        let bounds = rects.iter().fold(*first, |bounds, rect| Rect {
            x0: bounds.x0.min(rect.x0),
            y0: bounds.y0.min(rect.y0),
            x1: bounds.x1.max(rect.x1),
            y1: bounds.y1.max(rect.y1),
        });
        // About one rectangle per bucket.
        #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "a small positive count")]
        let per_axis = ((rects.len() as f64).sqrt().ceil() as usize).clamp(1, MAX_BUCKETS_PER_AXIS);
        let mut index = Self {
            rects: rects.to_vec(),
            bounds,
            columns: per_axis,
            rows: per_axis,
            offsets: vec![0; per_axis * per_axis + 1],
            items: Vec::new(),
        };
        // Counting sort of the (bucket, rectangle) pairs.
        for rect in rects {
            let (columns, rows) = index.bucket_range(*rect);
            for row in rows.0..=rows.1 {
                for column in columns.0..=columns.1 {
                    index.offsets[row * per_axis + column + 1] += 1;
                }
            }
        }
        for bucket in 0..per_axis * per_axis {
            index.offsets[bucket + 1] += index.offsets[bucket];
        }
        let mut cursors = index.offsets.clone();
        index.items = vec![0; index.offsets[per_axis * per_axis] as usize];
        for (position, rect) in rects.iter().enumerate() {
            let Ok(position) = u32::try_from(position) else { break };
            let (columns, rows) = index.bucket_range(*rect);
            for row in rows.0..=rows.1 {
                for column in columns.0..=columns.1 {
                    let cursor = &mut cursors[row * per_axis + column];
                    index.items[*cursor as usize] = position;
                    *cursor += 1;
                }
            }
        }
        index
    }

    /// The indexed rectangles.
    #[must_use]
    pub fn rects(&self) -> &[Rect] {
        &self.rects
    }

    fn bucket(&self, value: f64, low: f64, high: f64, count: usize) -> usize {
        let extent = high - low;
        if extent <= 0.0 || value <= low {
            return 0;
        }
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss,
            reason = "clamped to the bucket count"
        )]
        let bucket = ((value - low) / extent * count as f64) as usize;
        bucket.min(count - 1)
    }

    /// Inclusive bucket ranges, columns then rows, touched by `area`.
    fn bucket_range(&self, area: Rect) -> ((usize, usize), (usize, usize)) {
        let Rect { x0, y0, x1, y1 } = self.bounds;
        (
            (self.bucket(area.x0, x0, x1, self.columns), self.bucket(area.x1, x0, x1, self.columns)),
            (self.bucket(area.y0, y0, y1, self.rows), self.bucket(area.y1, y0, y1, self.rows)),
        )
    }

    /// Calls `visit` once with the position and rectangle of every indexed
    /// rectangle that touches or overlaps `area`. The sides of `area` may be
    /// infinite.
    pub fn query(&self, area: Rect, mut visit: impl FnMut(u32, Rect)) {
        if self.rects.is_empty() {
            return;
        }
        let (columns, rows) = self.bucket_range(area);
        for row in rows.0..=rows.1 {
            for column in columns.0..=columns.1 {
                let bucket = row * self.columns + column;
                let run = self.offsets[bucket] as usize..self.offsets[bucket + 1] as usize;
                for &position in &self.items[run] {
                    let rect = self.rects[position as usize];
                    if rect.x1 < area.x0 || rect.x0 > area.x1 || rect.y1 < area.y0 || rect.y0 > area.y1 {
                        continue;
                    }
                    // A rectangle spanning several buckets is reported from
                    // the one holding the corner of its overlap with `area`.
                    let home_column = self.bucket(rect.x0.max(area.x0), self.bounds.x0, self.bounds.x1, self.columns);
                    let home_row = self.bucket(rect.y0.max(area.y0), self.bounds.y0, self.bounds.y1, self.rows);
                    if home_column == column && home_row == row {
                        visit(position, rect);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scattered() -> Vec<Rect> {
        (0..40_u32)
            .map(|index| {
                let (column, row) = (f64::from(index % 8), f64::from(index / 8));
                Rect::from_origin_size(column * 50.0, row * 40.0, 30.0 + column, 20.0 + row)
            })
            .chain([Rect::from_origin_size(-20.0, -20.0, 500.0, 300.0)])
            .collect()
    }

    fn brute_force(rects: &[Rect], area: Rect) -> Vec<u32> {
        (0..u32::try_from(rects.len()).unwrap_or(0))
            .filter(|&position| {
                let rect = rects[position as usize];
                !(rect.x1 < area.x0 || rect.x0 > area.x1 || rect.y1 < area.y0 || rect.y0 > area.y1)
            })
            .collect()
    }

    fn queried(index: &SpatialIndex, area: Rect) -> Vec<u32> {
        let mut found = Vec::new();
        index.query(area, |position, _| found.push(position));
        found.sort_unstable();
        found
    }

    #[test]
    fn query_should_report_every_overlapping_rectangle_exactly_once() {
        let rects = scattered();
        let index = SpatialIndex::build(&rects);
        let area = Rect { x0: 60.0, y0: 30.0, x1: 240.0, y1: 130.0 };
        assert_eq!(queried(&index, area), brute_force(&rects, area));
    }

    #[test]
    fn query_should_accept_an_unbounded_band() {
        let rects = scattered();
        let index = SpatialIndex::build(&rects);
        let band = Rect { x0: f64::NEG_INFINITY, y0: 45.0, x1: f64::INFINITY, y1: 55.0 };
        assert_eq!(queried(&index, band), brute_force(&rects, band));
    }

    #[test]
    fn query_should_find_nothing_in_an_empty_index() {
        let index = SpatialIndex::build(&[]);
        assert!(queried(&index, Rect::from_origin_size(0.0, 0.0, 10.0, 10.0)).is_empty());
    }
}
