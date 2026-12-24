pub mod antiframe;
pub mod globals;
pub mod literals;
pub mod meta;

pub use antiframe::{antiframe, antiframe_computed, antiframe_frame};
pub use globals::rewrite_globals;
pub use literals::{
    has_origin_pinning_regex, rewrite_inline, rewrite_script, rewrite_script_bases,
    rewrite_script_forced, rewrite_script_forced_bases, rewrite_script_unescaped,
    rewrite_script_unescaped_bases,
};
pub use meta::rewrite_import_meta_url;

pub(crate) fn parse_module_or_script<'a>(
    allocator: &'a oxc_allocator::Allocator,
    js: &'a str,
) -> Option<oxc_ast::ast::Program<'a>> {
    let ret = oxc_parser::Parser::new(
        allocator,
        js,
        oxc_span::SourceType::default().with_module(true),
    )
    .parse();
    if !ret.diagnostics.is_empty() {
        // Script-only syntax fails the module parse; retry as
        // lenient script before giving up.
        let script = oxc_parser::Parser::new(allocator, js, oxc_span::SourceType::cjs())
            .with_options(crate::js::globals::lenient_options())
            .parse();
        return if script.diagnostics.is_empty() {
            Some(script.program)
        } else {
            None
        };
    }
    Some(ret.program)
}
